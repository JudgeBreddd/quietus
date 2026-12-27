#!/usr/bin/env bash
# Live check (C01 row 4): a recipe replayed on a rehearsal copy, driven only through Quietus's HTTP API.
# Fixture qtest-recipe: nginx serving a bind dir and a busybox app on a named volume; rehearsalCopyMaxMb 0 makes both
# overlays, so the copy really runs on overlay volumes (live is the read-only lower dir).
# 1. Save a recipe (set-image app busybox 1.36 -> 1.37, edit-config-line site/index.html, exec in app that prints a
#    password and greps the edited line through its read-only site mount) and replay it on a copy: the result is passed
#    and the recipe now has a provenAgainst row. Old and new are different images (C01-ui final: a run that compares an
#    image with itself proves nothing and writes no provenAgainst).
# 2. The log says the candidate passed `compose config -q`; the candidate file, captured while the run is up, also
#    passes `docker compose config -q` here on the host.
# 3. Every rehearsal network is internal on a /27 from 10.213.0.0/16; both mounts were overlays; the password is
#    nowhere in the stored report.
# 4. Live: index.html unchanged, StartedAt unchanged. Afterwards 0 containers, networks, volumes and mounts of the
#    rehearsal, and no scratch dir.
source "$(dirname "$0")/lib.sh"
source "$(dirname "$0")/rehearse-lib.sh"
STACK=qtest-recipe
SECRET=qtest-recipe-secret-5d1e
CAND=""

started_at() {
  local svc
  for svc in web app; do echo "$svc $(docker inspect -f '{{.State.StartedAt}}' "$(qt_container "$STACK" "$svc")")"; done
}

# REH_PROBE: keep the first candidate.json the run writes, to check it with the host's docker compose afterwards.
grab_candidate() {
  [ -z "$CAND" ] || return 0
  local f
  f=$(find "$QT_REH_DIR/qreh" -name candidate.json 2>/dev/null | head -1 || true)
  [ -n "$f" ] && cp "$f" "$QT_RUN_DIR/candidate.json" 2>/dev/null && CAND="$QT_RUN_DIR/candidate.json"
  return 0
}

# On any exit: what a rehearsal cut short by this check (the test Quietus goes first) can leave, by its exact label.
recipe_cleanup() {
  local rc=$?
  set +e
  if [ -n "$REH_ID" ] && [ -z "${QT_KEEP:-}" ]; then
    docker ps -aq --filter "label=quietus.rehearsal=$REH_ID" | xargs -r docker rm -f >/dev/null
    docker network ls -q --filter "label=quietus.rehearsal=$REH_ID" | xargs -r docker network rm >/dev/null
    docker volume ls -q --filter "label=quietus.rehearsal=$REH_ID" | xargs -r docker volume rm >/dev/null
  fi
  (exit $rc)
  qt_cleanup
}

mkdir -p "$QT_REH_DIR"
[ -z "$(ls -A "$QT_REH_DIR")" ] || qt_fail "rehearsal dir $QT_REH_DIR is not fresh"
QT_RUN_ARGS=(-v "$QT_REH_DIR:$QT_REH_DIR")
qt_registry nginx:alpine busybox:1.36 busybox:1.37
qt_start "$STACK"
trap recipe_cleanup EXIT
qt_admin
qt_api POST /stacks/sync
[ "$QT_STATUS" = 200 ] || qt_fail "sync returned HTTP $QT_STATUS"
qt_api POST "/stacks/$STACK/lifecycle/up"
[ "$QT_STATUS" = 200 ] || qt_fail "lifecycle up returned HTTP $QT_STATUS: $QT_BODY"
qt_wait_health "$(qt_container "$STACK" web)" healthy 90
qt_wait_health "$(qt_container "$STACK" app)" running 30
qt_api POST /stacks/sync
qt_api PATCH /settings "{\"rehearsalDir\":\"$QT_REH_DIR\",\"rehearsalFastfailS\":30,\"rehearsalCopyMaxMb\":0,\"rehearsalSubnetPool\":\"10.213.0.0/16\"}"
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH settings returned HTTP $QT_STATUS: $QT_BODY"

before=$(started_at)
site="$QT_RUN_DIR/stacks/$STACK/site/index.html"
site_sum=$(sha256sum "$site" | cut -d' ' -f1)
digest=$(reh_digest busybox:1.37)
[ -n "$digest" ] || qt_fail "no registry digest for busybox:1.37"

recipe=$(jq -nc --arg d "${digest#*@}" --arg s "$SECRET" '{v: 1, costs: [], steps: [
  {type: "set-image", service: "app", digest: $d},
  {type: "edit-config-line", file: "site/index.html", old: "greeting=live", new: "greeting=recipe"},
  {type: "exec", service: "app", cmd: ["sh", "-c", ("echo PASSWORD=" + $s + "; grep -qx greeting=recipe /site/index.html && echo edited line seen")]}
]}')
qt_api POST "/stacks/$STACK/recipes" "$recipe"
[ "$QT_STATUS" = 201 ] || qt_fail "save recipe returned HTTP $QT_STATUS: $QT_BODY"
RID=$(jq -r .id <<<"$QT_BODY")
qt_api GET "/stacks/$STACK/recipes/$RID"
[ "$(jq -c .recipe.provenAgainst <<<"$QT_BODY")" = null ] || qt_fail "a saved recipe is already proven: $QT_BODY"
qt_log "recipe $RID saved as a draft (provenAgainst null)"

REH_PROBE=grab_candidate
reh_run '{"service":"app","network":"sealed"}' "/stacks/$STACK/recipes/$RID/rehearse"
printf '%s' "$REH_NETS" | sed 's/^/  net: /'
jq -r '.report.log[]?' <<<"$REH_ROW" | sed 's/^/  log: /'
jq -r '.report.mounts[]? | "\(.svc) \(.target) \(.cls)"' <<<"$REH_ROW" | sed 's/^/  mount: /'

# passed with notes: app reads web's site dir, so the copy notes the shared overlay (and only that).
case "$(jq -r .result <<<"$REH_ROW")" in passed | "passed with notes") ;; *) qt_fail "result is $(jq -c '{result,reasons}' <<<"$REH_ROW"), not passed" ;; esac
jq -e '[.reasons[] | select(test("own overlay on a dir another service also mounts") | not)] == []' <<<"$REH_ROW" >/dev/null || qt_fail "a note other than the shared site dir: $(jq -c .reasons <<<"$REH_ROW")"
jq -e '.report.countsForAutoUpdate == true and .report.sameImage == false' <<<"$REH_ROW" >/dev/null || qt_fail "the run does not count, or reads as a self-compare"
jq -e '.report.log[] | select(. == "candidate: compose config -q ok")' <<<"$REH_ROW" >/dev/null || qt_fail "no compose config -q ok in the log"
jq -e '.report.log[] | select(. == "recipe step 3 exec: done")' <<<"$REH_ROW" >/dev/null || qt_fail "the exec step is not done in the log"
jq -e '.report.log[] | select(test("edited line seen"))' <<<"$REH_ROW" >/dev/null || qt_fail "the exec did not see the edited line in the copy"
for svc in web app; do
  jq -e --arg s "$svc" '.report.mounts[] | select(.svc == $s and .cls == "overlay")' <<<"$REH_ROW" >/dev/null || qt_fail "the $svc mount was not an overlay"
done
grep -q "$SECRET" <<<"$REH_ROW" && qt_fail "the exec's password is in the stored report"
[ -n "$REH_NETS" ] || qt_fail "never saw a rehearsal network"
grep -v 'internal=true' <<<"${REH_NETS%$'\n'}" && qt_fail "a rehearsal network was not internal"
grep -v 'subnet=10\.213\.[0-9]*\.[0-9]*/27' <<<"${REH_NETS%$'\n'}" && qt_fail "a rehearsal network is not a /27 from 10.213.0.0/16"

[ -n "$CAND" ] || qt_fail "never caught the candidate file while the run was up"
docker compose -f "$CAND" config -q || qt_fail "docker compose config -q refused the candidate file"
qt_log "host docker compose config -q on the captured candidate file: ok"

qt_api GET "/stacks/$STACK/recipes/$RID"
proven=$(jq -c .recipe.provenAgainst <<<"$QT_BODY")
[ "$proven" != null ] || qt_fail "the recipe was not proven: $QT_BODY"
[ "$(jq -r .recipe.provenAgainst.newDigest <<<"$QT_BODY")" = "${digest#*@}" ] || qt_fail "provenAgainst.newDigest is not the recipe's digest"
qt_log "provenAgainst row: $proven"

[ "$(sha256sum "$site" | cut -d' ' -f1)" = "$site_sum" ] || qt_fail "the live index.html changed"
grep -qx greeting=live "$site" || qt_fail "the live index.html lost its line"
after=$(started_at)
[ "$after" = "$before" ] || qt_fail "a live container restarted: before [$before] after [$after]"
reh_nothing_left
c=$(docker ps -aq --filter "label=quietus.rehearsal=$REH_ID" | wc -l)
n=$(docker network ls -q --filter "label=quietus.rehearsal=$REH_ID" | wc -l)
v=$(docker volume ls -q --filter "label=quietus.rehearsal=$REH_ID" | wc -l)
m=$(grep -c "qreh" /proc/mounts || true)
qt_log "after: containers=$c networks=$n volumes=$v qreh mounts=$m; live StartedAt equal: $(tr '\n' ' ' <<<"$after")"
[ "$c$n$v$m" = 0000 ] || qt_fail "rehearsal objects left"
qt_log "recipe $RID replayed on a copy: PASSED; provenAgainst written; live untouched; nothing left"
qt_log "PASS"
