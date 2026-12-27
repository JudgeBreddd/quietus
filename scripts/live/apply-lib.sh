# Shared setup for the C04 apply checks (check-apply-recipe.sh, check-apply-forced-fail.sh). Source after lib.sh and
# rehearse-lib.sh. Fixture qtest-needsenv: app images qtest-needsenv:1 and :2 built here from qtest-needsenv-image,
# pushed to the throwaway fixture registry (so they have digests), and a Postgres sidecar seeded with rows.
#
# The check's log starts with the head sha and its last line is PASS or FAIL, written by apply_cleanup after it has
# removed the fixture images and counted what is left: any qtest container or network left over is a FAIL.
STACK=qtest-needsenv
HOOK_SECRET="qtest-hook-$(od -An -tx1 -N8 /dev/urandom | tr -d ' \n')"
APPLY_OK=""
qt_log "head $(git -C "$QT_REPO" rev-parse HEAD 2>/dev/null || echo unknown)"

apply_cleanup() {
  local rc=$? left
  set +e
  if [ -n "$REH_ID" ] && [ -z "${QT_KEEP:-}" ]; then
    docker ps -aq --filter "label=quietus.rehearsal=$REH_ID" | xargs -r docker rm -f >/dev/null
    docker network ls -q --filter "label=quietus.rehearsal=$REH_ID" | xargs -r docker network rm >/dev/null
    docker volume ls -q --filter "label=quietus.rehearsal=$REH_ID" | xargs -r docker volume rm >/dev/null
  fi
  (exit $rc)
  qt_cleanup
  [ -n "${QT_KEEP:-}" ] && return $rc
  # Our own fixture images, by tag (plain rmi, never -f): the registry copies went with qt_cleanup.
  docker image rm qtest-needsenv:1 qtest-needsenv:2 >/dev/null 2>&1
  left="$(docker image ls -q 'qtest-needsenv')$(docker ps -aq --filter label=quietus-test=1 --filter name=qtest-)$(docker network ls -q --filter label=quietus-test=1 --filter name=qtest-)"
  qt_log "after cleanup: $(docker ps -aq --filter label=quietus-test=1 --filter name=qtest- | wc -l) qtest containers, $(docker network ls -q --filter label=quietus-test=1 --filter name=qtest- | wc -l) qtest networks, $(docker image ls -q qtest-needsenv | wc -l) qtest-needsenv images"
  if [ -n "$left" ]; then
    qt_log "FAIL (left behind: $left)"
    exit 1
  fi
  if [ $rc -eq 0 ] && [ -n "$APPLY_OK" ]; then qt_log PASS; else qt_log "FAIL (exit $rc)"; fi
  exit $rc
}

app_id() { qt_container "$STACK" app; }
db_id() { qt_container "$STACK" db; }
image_id() { docker image inspect -f '{{.Id}}' "$QT_REGISTRY/qtest-needsenv:$1"; }
app_image_id() { docker inspect -f '{{.Image}}' "$(app_id)"; }
compose_tag() { grep '^ *image: .*qtest-needsenv:' "$QT_RUN_DIR/stacks/$STACK/docker-compose.yml" | grep -o 'qtest-needsenv:[0-9]' | head -1; }
env_file() { echo "$QT_RUN_DIR/stacks/$STACK/.env"; }
conf_file() { echo "$QT_RUN_DIR/stacks/$STACK/conf/app.env"; }
work_logs() { qt_api GET /queue; jq -r '.workLogs[] | "\(.summary)\n\(.details // "")"' <<<"$QT_BODY"; }
summaries() { qt_api GET /queue; jq -r '.workLogs[].summary' <<<"$QT_BODY"; }

# row_counts: one "table rows" line per table of the fixture database, read by the check itself (not Quietus).
row_counts() {
  docker exec "$(db_id)" psql -U qtest -d qtest -XAt -F ' ' \
    -c "select 't1', count(*) from t1 union all select 't2', count(*) from t2 order by 1"
}

# inspect_shape: what a restore must put back, per live container: image, env, command, mounts, networks and labels.
# Left out: ids, times, state, and com.docker.compose.replace (the id of the container a recreate replaced).
inspect_shape() {
  local id
  for id in $(docker ps -aq --filter "label=com.docker.compose.project=$STACK" | sort); do
    docker inspect "$id" | jq -S '.[0] | {
      name: .Name, image: .Config.Image, imageId: .Image, env: (.Config.Env | sort), cmd: .Config.Cmd,
      mounts: ([.Mounts[] | "\(.Type) \(.Name // .Source) \(.Destination) rw=\(.RW)"] | sort),
      networks: (.NetworkSettings.Networks | keys),
      labels: (.Config.Labels | del(."com.docker.compose.replace"))
    }'
  done | jq -s -S 'sort_by(.name)'
}

# webhook CURRENT NEW DIGEST: what a watcher sends for the app container (custom webhook, shared secret).
webhook() {
  local body code
  body=$(jq -nc --arg c "$APP_NAME" --arg i "$QT_REGISTRY/qtest-needsenv" --arg cur "$1" --arg t "$2" --arg d "$3" '{container: $c, image: $i, currentTag: $cur, newTag: $t, digest: $d}')
  code=$(curl -sS -o "$QT_RUN_DIR/last-hook" -w '%{http_code}' -H 'Content-Type: application/json' -H "X-Quietus-Secret: $HOOK_SECRET" -d "$body" "$QT_BASE/api/webhooks/watcher/custom")
  [ "$code" = 200 ] || qt_fail "webhook returned HTTP $code: $(cat "$QT_RUN_DIR/last-hook")"
  qt_log "webhook $1 -> $2: $(jq -c '{decision,action}' "$QT_RUN_DIR/last-hook")"
}

# prove JSON: save a recipe, print its steps, rehearse it on a copy, require passed and a provenAgainst row. Sets RID.
prove() {
  qt_api POST "/stacks/$STACK/recipes" "$1"
  [ "$QT_STATUS" = 201 ] || qt_fail "save recipe returned HTTP $QT_STATUS: $QT_BODY"
  RID=$(jq -r .id <<<"$QT_BODY")
  jq -r '.steps | to_entries[] | "  recipe step \(.key + 1): \(.value | del(.digest) | tostring)"' <<<"$1"
  reh_run '{"service":"app","network":"sealed"}' "/stacks/$STACK/recipes/$RID/rehearse"
  case "$(jq -r .result <<<"$REH_ROW")" in passed | "passed with notes") ;; *)
    jq -r '.report.log[]?' <<<"$REH_ROW" | sed 's/^/  log: /'
    qt_fail "recipe $RID rehearsal: $(jq -c '{result,reasons}' <<<"$REH_ROW")" ;;
  esac
  reh_nothing_left
  qt_api GET "/stacks/$STACK/recipes/$RID"
  [ "$(jq -r .recipe.provenAgainst.service <<<"$QT_BODY")" = app ] || qt_fail "recipe $RID was not proven for app: $QT_BODY"
  qt_log "recipe $RID passed on the copy: $(jq -c '.recipe.provenAgainst | {service, provenAt}' <<<"$QT_BODY")"
}

# The recipe the live update can replay: v2's digest, and the line v2 needs, in a file of the stack folder.
# env_recipe [FILE]: FILE defaults to conf/app.env (a bind mount the copy copies); check-recipe-dotenv passes .env.
env_recipe() {
  jq -nc --arg d "$D2" --arg f "${1:-conf/app.env}" '{v: 1, costs: [], steps: [
    {type: "set-image", service: "app", digest: $d},
    {type: "edit-config-line", file: $f, old: "NEW_FLAG=0", new: "NEW_FLAG=1"}
  ]}'
}

# wait_note REGEX [SECONDS]: wait until a work-log summary matches.
wait_note() {
  local i
  for i in $(seq 1 "${2:-600}"); do
    summaries | grep -qE "$1" && return 0
    sleep 1
  done
  qt_fail "no work-log note matching /$1/ in ${2:-600} s; last notes: $(summaries | head -8 | tr '\n' '|')"
}

# apply_setup: images, registry, test Quietus, admin, the stack up and healthy with rows, settings for rehearsals and
# webhooks, R05's host readers allowed (a restore runs), the stack auto-all with startupGraceSec 10.
apply_setup() {
  qt_lock
  trap apply_cleanup EXIT
  mkdir -p "$QT_REH_DIR"
  [ -z "$(ls -A "$QT_REH_DIR")" ] || qt_fail "rehearsal dir $QT_REH_DIR is not fresh"
  QT_RUN_ARGS=("${QT_RUN_ARGS[@]+"${QT_RUN_ARGS[@]}"}" -v "$QT_REH_DIR:$QT_REH_DIR")  # a check may add its own first
  qt_pull busybox:1.36
  local v
  for v in 1 2; do
    docker build -q -t "qtest-needsenv:$v" --build-arg "V=$v" "$QT_FIXTURES/qtest-needsenv-image" >/dev/null || qt_fail "could not build qtest-needsenv:$v"
  done
  [ "$(docker image inspect -f '{{.Id}}' qtest-needsenv:1)" != "$(docker image inspect -f '{{.Id}}' qtest-needsenv:2)" ] || qt_fail "v1 and v2 are the same image"
  qt_registry postgres:16-alpine qtest-needsenv:1 qtest-needsenv:2
  trap apply_cleanup EXIT
  qt_start "$STACK"
  trap apply_cleanup EXIT
  printf 'NEW_FLAG=0\n' >"$(env_file)"
  mkdir -p "$(dirname "$(conf_file)")"
  printf 'NEW_FLAG=0\n' >"$(conf_file)"
  CONF0_SUM=$(sha256sum "$(conf_file)" | cut -d' ' -f1)
  qt_admin
  qt_api POST /stacks/sync
  qt_api POST "/stacks/$STACK/lifecycle/up"
  [ "$QT_STATUS" = 200 ] || qt_fail "lifecycle up returned HTTP $QT_STATUS: $QT_BODY"
  qt_wait_health "$(db_id)" healthy 90
  qt_wait_health "$(app_id)" healthy 60
  local i
  for i in $(seq 1 30); do
    docker exec "$(db_id)" psql -q -U qtest -d qtest \
      -c "create table t1(id int); insert into t1 select generate_series(1,500); create table t2(name text); insert into t2 values ('a'),('b');" 2>/dev/null && break
    [ "$i" = 30 ] && qt_fail "could not seed the fixture database"
    sleep 1
  done
  qt_api POST /stacks/sync
  APP_NAME=$(docker inspect -f '{{.Name}}' "$(app_id)" | tr -d /)
  local net
  net=$(docker network inspect -f '{{range .IPAM.Config}}{{.Subnet}}{{end}}' "${STACK}_default")
  [ "$net" = 10.213.0.0/27 ] || qt_fail "fixture network subnet is $net, not 10.213.0.0/27"
  qt_api PATCH /settings "{\"rehearsalDir\":\"$QT_REH_DIR\",\"rehearsalFastfailS\":30,\"rehearsalSubnetPool\":\"10.213.0.0/16\",\"watcherWebhookSecret\":\"$HOOK_SECRET\",\"costlyRecipePolicy\":\"wait\"}"
  [ "$QT_STATUS" = 200 ] || qt_fail "PATCH settings returned HTTP $QT_STATUS: $QT_BODY"
  # R05: a restore refuses while a host monitor reads / or Docker's data root; each such read-only reader is named.
  local root readers
  root=$(docker info -f '{{.DockerRootDir}}')
  readers=$(docker ps -q | xargs -r docker inspect -f '{{.Name}}{{range .Mounts}} {{.Source}}:{{.RW}}{{end}}' | awk -v r="$root" '{for (i = 2; i <= NF; i++) if ($i == "/:false" || $i == r ":false") { print substr($1, 2); break }}')
  qt_api PATCH /settings "$(printf '%s\n' $readers | jq -Rnc '{restoreAllowedReaders: [inputs | select(length > 0)]}')"
  [ "$QT_STATUS" = 200 ] || qt_fail "PATCH restoreAllowedReaders returned HTTP $QT_STATUS: $QT_BODY"
  qt_log "read-only readers of / or $root allowed for the restore: [$(tr '\n' ' ' <<<"$readers")]"
  # Out of the update window (12 h from now) until a check clears the tags: a webhook only stores the pending update.
  AWAY="window:$(printf '%02d' $(( (10#$(date -u +%H) + 12) % 24 )))"
  qt_api PATCH "/stacks/$STACK" "{\"tier\":\"auto-all\",\"startupGraceSec\":10,\"tags\":[\"$AWAY\"]}"
  [ "$QT_STATUS" = 200 ] || qt_fail "PATCH stack returned HTTP $QT_STATUS: $QT_BODY"
  D1=$(reh_digest qtest-needsenv:1); D2=$(reh_digest qtest-needsenv:2)
  D1=${D1#*@}; D2=${D2#*@}
  [ -n "$D1" ] && [ -n "$D2" ] && [ "$D1" != "$D2" ] || qt_fail "missing or equal registry digests: 1 $D1, 2 $D2"
  [ "$(app_image_id)" = "$(image_id 1)" ] || qt_fail "app does not start on qtest-needsenv:1"
  qt_log "fixture up on $net: app v1 ($D1), v2 is $D2; rows: $(row_counts | tr '\n' ' ')"
}
