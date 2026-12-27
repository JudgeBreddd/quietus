#!/usr/bin/env bash
# Live check (C01 recipe, review round 2): a proven recipe replayed on the LIVE stack by the updater, driven only
# through Quietus's HTTP API. Fixture qtest-recipe-live (own network pinned to 10.213.0.0/27); fixture registry holds
# busybox 1.35, 1.36 and 1.37, three different digests.
# 1. Recipe A (set-image app 1.37, edit site/index.html, exec in app) is rehearsed and proven on a copy. A webhook
#    outside the update window stores the pending update; the owner's Update click replays A on live: the file is
#    edited, the compose tag is 1.37, the running image id is 1.37's, and the exec ran on live.
# 2. Recipe B (set-image app 1.36, edit the line again, exec that fails only when a marker exists on live) is proven
#    on a copy, then the marker is put on live. The click fails after up and rolls back: file, tag and running image
#    are 1.37's again, and the rollback note names the exec step that ran and was not undone.
# 3. Recipe C is costly (set-image app 1.35) and proven. A webhook inside the window on an auto-all stack is held:
#    no composeUp (StartedAt unchanged, tag still 1.37), one "waits" note, no health-fix item.
# 4. (round 3, the up choke point) Recipe C still applies (live runs its old digest D37). The fixture registry's 1.37
#    tag is moved to 1.36's image; an operator-API pull fetches it and an operator-API up is refused with 409: StartedAt
#    and the running image id unchanged. Then the owner's Update click replays C: tag 1.35, image 1.35, app restarted, C's exec wrote /data/recipe-c on live.
# 5. (round 4) pull, down, up: refused with no container left; the click starts app and replays C.
# 6. (round 5) an update whose rollback up fails (registry gone mid-update): the next click replays the recipe.
# Every rehearsal network must be a /27 of 10.213.0.0/16 other than the fixture's own 10.213.0.0/27.
source "$(dirname "$0")/lib.sh"
source "$(dirname "$0")/rehearse-lib.sh"
STACK=qtest-recipe-live
SECRET=qtest-live-secret-8c2f
HOOK_SECRET="qtest-hook-$(od -An -tx1 -N8 /dev/urandom | tr -d ' \n')"

live_cleanup() {
  local rc=$?
  set +e
  # What a rehearsal cut short by this check can leave, by its exact label (the last one started).
  if [ -n "$REH_ID" ] && [ -z "${QT_KEEP:-}" ]; then
    docker ps -aq --filter "label=quietus.rehearsal=$REH_ID" | xargs -r docker rm -f >/dev/null
    docker network ls -q --filter "label=quietus.rehearsal=$REH_ID" | xargs -r docker network rm >/dev/null
    docker volume ls -q --filter "label=quietus.rehearsal=$REH_ID" | xargs -r docker volume rm >/dev/null
  fi
  (exit $rc)
  qt_cleanup
}

app_id() { qt_container "$STACK" app; }
app_image_id() { docker inspect -f '{{.Image}}' "$(app_id)"; }
image_id() { docker image inspect -f '{{.Id}}' "$QT_REGISTRY/$1"; }
compose_tag() { grep -o "busybox:1\.3[0-9]" "$QT_RUN_DIR/stacks/$STACK/docker-compose.yml" | head -1; }
site_line() { grep '^greeting=' "$QT_RUN_DIR/stacks/$STACK/site/index.html"; }
started_at() { docker inspect -f '{{.State.StartedAt}}' "$(app_id)"; }
work_logs() { qt_api GET /queue; jq -r '.workLogs[] | "\(.summary)\n\(.details // "")"' <<<"$QT_BODY"; }

# webhook TAG DIGEST: what a watcher sends for the app container (custom webhook, shared secret in the header).
webhook() {
  local body code
  body=$(jq -nc --arg c "$APP_NAME" --arg i "$QT_REGISTRY/busybox" --arg cur "$1" --arg t "$2" --arg d "$3" '{container: $c, image: $i, currentTag: $cur, newTag: $t, digest: $d}')
  code=$(curl -sS -o "$QT_RUN_DIR/last-hook" -w '%{http_code}' -H 'Content-Type: application/json' -H "X-Quietus-Secret: $HOOK_SECRET" -d "$body" "$QT_BASE/api/webhooks/watcher/custom")
  [ "$code" = 200 ] || qt_fail "webhook returned HTTP $code: $(cat "$QT_RUN_DIR/last-hook")"
  qt_log "webhook $1 -> $2: $(jq -c '{decision,action}' "$QT_RUN_DIR/last-hook")"
}

# prove JSON: save a recipe, rehearse it on a copy, require passed and provenAgainst for app at its digest. Sets RID.
prove() {
  qt_api POST "/stacks/$STACK/recipes" "$1"
  [ "$QT_STATUS" = 201 ] || qt_fail "save recipe returned HTTP $QT_STATUS: $QT_BODY"
  RID=$(jq -r .id <<<"$QT_BODY")
  reh_run '{"service":"app","network":"sealed"}' "/stacks/$STACK/recipes/$RID/rehearse"
  [ "$(jq -r .result <<<"$REH_ROW")" = passed ] || { jq -r '.report.log[]?' <<<"$REH_ROW" | sed 's/^/  log: /'; qt_fail "recipe $RID rehearsal: $(jq -c '{result,reasons}' <<<"$REH_ROW")"; }
  [ -n "$REH_NETS" ] || qt_fail "no rehearsal network was seen while recipe $RID rehearsed"
  grep -v 'subnet=10\.213\.[0-9]*\.[0-9]*/27' <<<"${REH_NETS%$'\n'}" && qt_fail "a rehearsal network is not a /27 from 10.213.0.0/16"
  grep 'subnet=10\.213\.0\.0/27' <<<"$REH_NETS" && qt_fail "a rehearsal network took the fixture's own 10.213.0.0/27"
  qt_log "rehearsal networks: $(grep -o 'subnet=[0-9./]*' <<<"$REH_NETS" | tr '\n' ' ')"
  reh_nothing_left
  qt_api GET "/stacks/$STACK/recipes/$RID"
  qt_log "recipe $RID proven: $(jq -c .recipe.provenAgainst <<<"$QT_BODY")"
  [ "$(jq -r .recipe.provenAgainst.service <<<"$QT_BODY")" = app ] || qt_fail "provenAgainst does not name app"
}

# click TAG: the owner's Update click on the stack page (force skips the agent-routing policy, not the recipe gate).
# click TAG [RECIPE_ID]: the Update click; RECIPE_ID is the costly recipe the owner approved.
click() {
  qt_api POST "/stacks/$STACK/update" "$(jq -nc --arg t "$1" --arg r "${2:-}" '{serviceName: "app", newTag: $t, force: true} + (if $r == "" then {} else {approvedRecipeId: $r} end)')"
  qt_log "click -> $1: HTTP $QT_STATUS $(jq -c '{ok,rolledBack,held,error,message}' <<<"$QT_BODY")"
}

mkdir -p "$QT_REH_DIR"
[ -z "$(ls -A "$QT_REH_DIR")" ] || qt_fail "rehearsal dir $QT_REH_DIR is not fresh"
QT_RUN_ARGS=(-v "$QT_REH_DIR:$QT_REH_DIR")
qt_registry nginx:alpine busybox:1.35 busybox:1.36 busybox:1.37
qt_start "$STACK"
trap live_cleanup EXIT
qt_admin
qt_api POST /stacks/sync
qt_api POST "/stacks/$STACK/lifecycle/up"
[ "$QT_STATUS" = 200 ] || qt_fail "lifecycle up returned HTTP $QT_STATUS: $QT_BODY"
qt_wait_health "$(qt_container "$STACK" web)" healthy 90
qt_wait_health "$(app_id)" running 30
qt_api POST /stacks/sync
APP_NAME=$(docker inspect -f '{{.Name}}' "$(app_id)" | tr -d /)
net=$(docker network inspect -f '{{range .IPAM.Config}}{{.Subnet}}{{end}}' "${STACK}_default")
[ "$net" = 10.213.0.0/27 ] || qt_fail "fixture network subnet is $net, not 10.213.0.0/27"
qt_log "fixture network ${STACK}_default on $net"
qt_api PATCH /settings "{\"rehearsalDir\":\"$QT_REH_DIR\",\"rehearsalFastfailS\":30,\"rehearsalCopyMaxMb\":0,\"rehearsalSubnetPool\":\"10.213.0.0/16\",\"watcherWebhookSecret\":\"$HOOK_SECRET\",\"costlyRecipePolicy\":\"wait\"}"
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH settings returned HTTP $QT_STATUS: $QT_BODY"
# Out of the update window (12 h from now): a webhook only stores the pending update.
away="window:$(printf '%02d' $(( (10#$(date -u +%H) + 12) % 24 )))"
qt_api PATCH "/stacks/$STACK" "{\"tier\":\"auto-all\",\"startupGraceSec\":10,\"tags\":[\"$away\"]}"
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH stack returned HTTP $QT_STATUS: $QT_BODY"

D35=$(reh_digest busybox:1.35); D36=$(reh_digest busybox:1.36); D37=$(reh_digest busybox:1.37)
D35=${D35#*@}; D36=${D36#*@}; D37=${D37#*@}
[ -n "$D35" ] && [ -n "$D36" ] && [ -n "$D37" ] || qt_fail "missing a registry digest"
[ "$D36" != "$D37" ] && [ "$D35" != "$D37" ] || qt_fail "the fixture digests are not different"
qt_log "digests: 1.35 $D35, 1.36 $D36, 1.37 $D37"
[ "$(app_image_id)" = "$(image_id busybox:1.36)" ] || qt_fail "app does not start on busybox:1.36"

# --- 1. proven recipe, owner click, replayed on live ---
prove "$(jq -nc --arg d "$D37" --arg s "$SECRET" '{v: 1, costs: [], steps: [
  {type: "set-image", service: "app", digest: $d},
  {type: "edit-config-line", file: "site/index.html", old: "greeting=live", new: "greeting=recipe"},
  {type: "exec", service: "app", cmd: ["sh", "-c", ("echo PASSWORD=" + $s + "; echo replayed > /data/recipe-a")]}
]}')"
RID_A=$RID
webhook 1.36 1.37 "$D37"
qt_api GET /stacks
[ "$(jq -r --arg s "$STACK" '.stacks[] | select(.name == $s) | .pendingUpdate.newTag' <<<"$QT_BODY")" = 1.37 ] || qt_fail "no pending update to 1.37 after the webhook: $QT_BODY"
click 1.37
[ "$QT_STATUS" = 200 ] && jq -e '.ok == true' <<<"$QT_BODY" >/dev/null || qt_fail "the click on a proven recipe did not update"
[ "$(site_line)" = greeting=recipe ] || qt_fail "live index.html is $(site_line), not the recipe's edit"
[ "$(compose_tag)" = busybox:1.37 ] || qt_fail "compose tag is $(compose_tag), not busybox:1.37"
[ "$(app_image_id)" = "$(image_id busybox:1.37)" ] || qt_fail "app runs $(app_image_id), not busybox:1.37 $(image_id busybox:1.37)"
docker exec "$(app_id)" cat /data/recipe-a | grep -qx replayed || qt_fail "the exec step did not run on live"
logs=$(work_logs)
grep -q "$SECRET" <<<"$logs" && qt_fail "the exec's password is in the work log"
qt_log "1. replayed on live: site $(site_line), tag $(compose_tag), image $(app_image_id), /data/recipe-a written; password not in the work log"

# --- 2. after-up exec failure on live: everything returns ---
# R05 (main): a restore refuses while a host monitor reads / or Docker's data root (check-restore.sh proves that
# refusal). Here the rollback's restore is what is tested, so each such read-only reader on this host is named first.
root=$(docker info -f '{{.DockerRootDir}}')
readers=$(docker ps -q | xargs -r docker inspect -f '{{.Name}}{{range .Mounts}} {{.Source}}:{{.RW}}{{end}}' | awk -v r="$root" '{for (i = 2; i <= NF; i++) if ($i == "/:false" || $i == r ":false") { print substr($1, 2); break }}')
qt_api PATCH /settings "$(printf '%s\n' $readers | jq -Rnc '{restoreAllowedReaders: [inputs | select(length > 0)]}')"
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH restoreAllowedReaders returned HTTP $QT_STATUS: $QT_BODY"
qt_log "read-only readers of / or $root on this host, allowed for the rollback's restore: [$(tr '\n' ' ' <<<"$readers")]"
prove "$(jq -nc --arg d "$D36" '{v: 1, costs: [], steps: [
  {type: "set-image", service: "app", digest: $d},
  {type: "edit-config-line", file: "site/index.html", old: "greeting=recipe", new: "greeting=second"},
  {type: "exec", service: "app", cmd: ["sh", "-c", "if [ -f /data/fail-on-live ]; then echo forced failure; exit 3; fi; echo ok"]}
]}')"
RID_B=$RID
# Our own fixture container: the marker exists only on live, after the copy proved B.
docker exec "$(app_id)" touch /data/fail-on-live
img_before=$(app_image_id)
webhook 1.37 1.36 "$D36"
click 1.36
[ "$QT_STATUS" = 500 ] && jq -e '.ok == false and .rolledBack == true' <<<"$QT_BODY" >/dev/null || qt_fail "the failing exec was not rolled back"
jq -e '.message | test("exec")' <<<"$QT_BODY" >/dev/null || qt_fail "the failure is not the exec step: $QT_BODY"
qt_wait_health "$(app_id)" running 30
[ "$(site_line)" = greeting=recipe ] || qt_fail "after rollback live index.html is $(site_line)"
[ "$(compose_tag)" = busybox:1.37 ] || qt_fail "after rollback compose tag is $(compose_tag)"
[ "$(app_image_id)" = "$(image_id busybox:1.37)" ] || qt_fail "after rollback app runs $(app_image_id), not busybox:1.37"
rolled=$(work_logs | grep -A3 '^Rolled back app' || true)
printf '%s\n' "$rolled" | sed 's/^/  rollback note: /'
grep -q 'Recipe exec steps that ran and were NOT undone: step 3 exec on app' <<<"$rolled" || qt_fail "the rollback note does not name the exec step"
qt_log "2. rolled back: site $(site_line), tag $(compose_tag), image $(app_image_id) (was $img_before)"

# --- 3. costly recipe, auto-update by webhook: held ---
prove "$(jq -nc --arg d "$D35" '{v: 1, costs: ["qtest: drops the app cache"], steps: [
  {type: "set-image", service: "app", digest: $d},
  {type: "exec", service: "app", cmd: ["sh", "-c", "echo replayed > /data/recipe-c"]}
]}')"
qt_api PATCH "/stacks/$STACK" '{"tags":[]}'
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH stack tags returned HTTP $QT_STATUS"
s0=$(started_at)
webhook 1.37 1.35 "$D35"
jq -e '.decision == "auto-update" or .action == "auto-update" or (.decision // "" | test("auto"))' "$QT_RUN_DIR/last-hook" >/dev/null || qt_log "webhook answer: $(cat "$QT_RUN_DIR/last-hook")"
for i in $(seq 1 60); do
  work_logs | grep -q '^Auto-update of app waits:' && break
  [ "$i" = 60 ] && qt_fail "no hold note within 60 s"
  sleep 1
done
sleep 3
held=$(work_logs | grep '^Auto-update of app waits:')
qt_log "hold note: $held"
[ "$(wc -l <<<"$held")" = 1 ] || qt_fail "expected one hold note"
grep -q 'qtest: drops the app cache' <<<"$held" || qt_fail "the hold note does not name the cost"
[ "$(started_at)" = "$s0" ] || qt_fail "app restarted: StartedAt $s0 -> $(started_at)"
[ "$(compose_tag)" = busybox:1.37 ] || qt_fail "compose tag changed to $(compose_tag)"
qt_api GET /queue
[ "$(jq '[.queue[] | select(.kind == "health-fix")] | length' <<<"$QT_BODY")" = 0 ] || qt_fail "a health-fix item was queued for a hold"
qt_api GET /stacks
[ "$(jq -r --arg s "$STACK" '.stacks[] | select(.name == $s) | .pendingUpdate.newTag' <<<"$QT_BODY")" = 1.35 ] || qt_fail "the pending update did not stay"
qt_log "3. costly recipe held on webhook: StartedAt unchanged ($s0), tag $(compose_tag), pending 1.35 stays, no health-fix item"

# --- 4. operator pull of a moved tag, then up: refused; the Update click replays ---
qt_api PATCH /settings '{"operatorApiEnabled":true}'
[ "$QT_STATUS" = 200 ] || qt_fail "enabling the operator API returned HTTP $QT_STATUS"
qt_api POST /operator-keys '{"name":"qtest-recipe","scope":"full-access"}'
[ "$QT_STATUS" = 200 ] || qt_fail "creating an operator key returned HTTP $QT_STATUS"
op_key=$(jq -r .rawKey <<<"$QT_BODY")  # never printed
op() {
  QT_STATUS=$(curl -sS -o "$QT_RUN_DIR/op.json" -w '%{http_code}' -X POST -H "Authorization: Bearer $op_key" "$QT_BASE/api/v1/stacks/$STACK/$1") || QT_STATUS=000
  QT_BODY=$(cat "$QT_RUN_DIR/op.json")
  qt_log "operator $1: HTTP $QT_STATUS $(head -c 300 <<<"$QT_BODY")"
}
id37=$(image_id busybox:1.37); id36=$(image_id busybox:1.36)
# Our own fixture registry: its 1.37 tag now names 1.36's image; the local tag goes back to the old 1.37 image.
docker tag "$QT_REGISTRY/busybox:1.36" "$QT_REGISTRY/busybox:1.37"
docker push -q "$QT_REGISTRY/busybox:1.37" >/dev/null || qt_fail "could not move the registry's 1.37 tag"
docker tag "$id37" "$QT_REGISTRY/busybox:1.37"
[ "$(image_id busybox:1.37)" = "$id37" ] || qt_fail "local 1.37 tag did not go back to the old image"
s4=$(started_at); img4=$(app_image_id)
[ "$img4" = "$id37" ] || qt_fail "app does not run the old 1.37 image before step 4"
op pull
[ "$QT_STATUS" = 200 ] || qt_fail "operator pull returned HTTP $QT_STATUS"
[ "$(image_id busybox:1.37)" = "$id36" ] || qt_fail "the operator pull did not fetch the moved 1.37 tag"
op up
[ "$QT_STATUS" = 409 ] || qt_fail "operator up after the pull returned HTTP $QT_STATUS, not 409"
jq -e '.error | test("change its image with Update so the recipe replays")' <<<"$QT_BODY" >/dev/null || qt_fail "the 409 does not say to use Update"
[ "$(started_at)" = "$s4" ] || qt_fail "app restarted on a refused up: StartedAt $s4 -> $(started_at)"
[ "$(app_image_id)" = "$img4" ] || qt_fail "app image changed on a refused up: $(app_image_id)"
qt_log "4a. operator pull fetched a new 1.37 ($id36), up refused 409: StartedAt $s4 and image $img4 unchanged"

# --- 5. (round 4) pull, then down, then up: no container is left, the gate compares with what app last ran ---
op down
[ "$QT_STATUS" = 200 ] || qt_fail "operator down returned HTTP $QT_STATUS"
[ -z "$(app_id)" ] || qt_fail "app still has a container after the down"
for how in op ui; do
  if [ "$how" = op ]; then op up; else qt_api POST "/stacks/$STACK/lifecycle/up" '{}'; fi
  [ "$QT_STATUS" = 409 ] || qt_fail "$how up after pull and down returned HTTP $QT_STATUS, not 409"
  jq -e '.error | test("change its image with Update so the recipe replays")' <<<"$QT_BODY" >/dev/null || qt_fail "the $how 409 does not say to use Update"
  jq -e '.error | test("last ran")' <<<"$QT_BODY" >/dev/null || qt_fail "the $how 409 does not compare with the image app last ran"
done
[ -z "$(docker ps -aq --filter "label=com.docker.compose.project=$STACK")" ] || qt_fail "a refused up after a down started a container"
qt_log "5a. pull, down, up (operator and UI): 409 both, no container of $STACK exists"
# The click below (4b/5b) starts app from no container and replays recipe C.
# C has a cost, so a click without its approval is refused, names C, and starts nothing.
click 1.35
[ "$QT_STATUS" = 409 ] && jq -e --arg r "$RID" '.needsApproval == true and .recipeId == $r' <<<"$QT_BODY" >/dev/null || qt_fail "the click without an approval was not refused for recipe C: $QT_BODY"
[ -z "$(docker ps -aq --filter "label=com.docker.compose.project=$STACK")" ] || qt_fail "the click without an approval started a container"
click 1.35 "$RID"
[ "$QT_STATUS" = 200 ] && jq -e '.ok == true' <<<"$QT_BODY" >/dev/null || qt_fail "the Update click on the held costly recipe did not update"
qt_wait_health "$(app_id)" running 30
[ "$(compose_tag)" = busybox:1.35 ] || qt_fail "after the click compose tag is $(compose_tag), not busybox:1.35"
[ "$(app_image_id)" = "$(image_id busybox:1.35)" ] || qt_fail "after the click app runs $(app_image_id), not busybox:1.35"
[ "$(started_at)" != "$s4" ] || qt_fail "the click did not restart app"
docker exec "$(app_id)" cat /data/recipe-c | grep -qx replayed || qt_fail "recipe C's exec step did not run on live after the click"
qt_log "4b/5b. Update click after the down started app and replayed C: tag $(compose_tag), image $(app_image_id), StartedAt $(started_at)"
RID_C=$RID

# --- 6. (round 5 P2-1) a failed update whose rollback up fails: the next click replays the recipe ---
# Recipe E (1.35 -> 1.36, exec that fails slowly while the marker is on live). During its exec our own fixture registry
# is stopped and the local 1.35 tag removed, so the rollback restores the data and then cannot start app on 1.35: the
# 1.36 container (seen by a sync while it ran) is left stopped. The record must say 1.35 (what the data matches), so the
# next click replays E (it fails again on the marker and rolls back cleanly) instead of "already applied".
qt_api PATCH "/stacks/$STACK" "{\"tags\":[\"$away\"]}"
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH stack tags returned HTTP $QT_STATUS"
docker exec "$(app_id)" rm -f /data/fail-on-live
# Step 5's down removed web and the click started only app; a rehearsal needs every service live. The gate lets this
# up through: app's compose image is the one it runs, web has no recipe.
qt_api POST "/stacks/$STACK/lifecycle/up" '{}'
[ "$QT_STATUS" = 200 ] || qt_fail "lifecycle up before recipe E returned HTTP $QT_STATUS: $QT_BODY"
prove "$(jq -nc --arg d "$D36" '{v: 1, costs: [], steps: [
  {type: "set-image", service: "app", digest: $d},
  {type: "exec", service: "app", cmd: ["sh", "-c", "if [ -f /data/fail-on-live ]; then sleep 20; echo forced failure; exit 3; fi; echo replayed > /data/recipe-e"]}
]}')"
RID_E=$RID
docker exec "$(app_id)" touch /data/fail-on-live
id35=$(image_id busybox:1.35); id36=$(image_id busybox:1.36)
webhook 1.35 1.36 "$D36"
# While E's exec sleeps on the new container: the rollback's image goes away (our registry and our local tag only).
(
  for _ in $(seq 1 120); do [ "$(app_image_id 2>/dev/null)" = "$id36" ] && break; sleep 1; done
  docker stop "$QT_REG_NAME" >/dev/null
  docker image rm "$QT_REGISTRY/busybox:1.35" >/dev/null
) &
saboteur=$!
click 1.36
wait "$saboteur"
[ "$QT_STATUS" = 500 ] && jq -e '.ok == false and .rolledBack == false' <<<"$QT_BODY" >/dev/null || qt_fail "the first click was not a failed update with an incomplete rollback"
jq -e '.message | test("rollback up failed")' <<<"$QT_BODY" >/dev/null || qt_fail "the first click did not fail at the rollback up: $QT_BODY"
[ -z "$(docker ps -q --filter "label=com.docker.compose.project=$STACK" --filter "label=com.docker.compose.service=app")" ] || qt_fail "app runs after the failed rollback up"
qt_log "6a. update to 1.36 failed, data restored, rollback up failed: app is not running ($(docker ps -a --filter "label=com.docker.compose.project=$STACK" --filter "label=com.docker.compose.service=app" --format '{{.Image}} {{.Status}}'))"
docker start "$QT_REG_NAME" >/dev/null
for _ in $(seq 1 20); do curl -fsS "http://$QT_REGISTRY/v2/" >/dev/null 2>&1 && break; sleep 1; done
# A pull (not a local tag) brings back the registry digest liveProof reads.
docker pull -q "$QT_REGISTRY/busybox:1.35" >/dev/null || qt_fail "could not pull 1.35 back from the restarted registry"
[ "$(image_id busybox:1.35)" = "$id35" ] || qt_fail "the local 1.35 tag did not come back"
webhook 1.35 1.36 "$D36"
applied_before=$(work_logs | grep -c 'was already applied' || true)
click 1.36
# The rollback's before-shape takes app's image from the record (1.35), not the exited 1.36 leftover: rolled back.
[ "$QT_STATUS" = 500 ] && jq -e '.ok == false and .rolledBack == true' <<<"$QT_BODY" >/dev/null || qt_fail "the second click did not replay E and roll back: $QT_BODY"
jq -e '.message | test("rollback incomplete") | not' <<<"$QT_BODY" >/dev/null || qt_fail "the second click's rollback was called incomplete: $QT_BODY"
jq -e '.message | test("Recipe failed, update rolled back: step 2 exec on app")' <<<"$QT_BODY" >/dev/null || qt_fail "the second click did not run E's exec: $QT_BODY"
[ "$(work_logs | grep -c 'was already applied' || true)" = "$applied_before" ] || qt_fail "the second click called E already applied"
qt_wait_health "$(app_id)" running 30
[ "$(compose_tag)" = busybox:1.35 ] || qt_fail "after the second rollback compose tag is $(compose_tag)"
[ "$(app_image_id)" = "$id35" ] || qt_fail "after the second rollback app runs $(app_image_id), not busybox:1.35"
qt_log "6b. second click replayed E (its exec ran and failed on the marker), not called already applied; rolled back cleanly: tag $(compose_tag), image $(app_image_id)"
qt_log "recipes: A $RID_A, B $RID_B, C $RID_C, E $RID_E"
qt_log "PASS"
