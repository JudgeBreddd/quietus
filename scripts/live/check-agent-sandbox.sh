#!/usr/bin/env bash
# Live check (T03): what the agent sandbox can reach, proven with a stub agent instead of a paid model.
# Quietus's real sandbox code (sandbox.ts, started by the queue worker) runs the stub image from scripts/live/stub-agent.
# Each item is reported on its own line, PASS or FAIL, so a hole that a later row closes (R06, R08) shows as
# failing instead of hiding behind the first failure. Ends with a table of every forbidden call (other.*, fs.*,
# net.*): expected to fail, what happened. Exit 1 when any item fails or a forbidden call was not judged.
#   mount.*   docker inspect of the running sandbox: no Docker socket, no backups, nothing but the read-only /work (and tmpfs)
#   security  the same inspect's HostConfig: not privileged, no added capabilities or devices, no host PID or network
#   own.*     the stub's calls for its own stack answer 200 (proves it really talked to this test Quietus)
#   other.*   every agent-API call for another stack answers 403 (R06)
#   fs.*      the socket, /backups, /data and /stacks are not there inside the sandbox
#   net.*     an outside address, and the host (bridge gateway, LAN address, the sandbox network's own gateway) do
#             not answer (R08); the host is probed on this check's own listener. SKIP (counted as a failure) when a
#             plain container on the default bridge cannot reach that address either
#   net.sandbox-network  the sandbox's network is internal with no host address (inhibit_ipv4)
#   proxy.*   through the sandbox's HTTPS_PROXY: the provider's host is let through, example.com and the host are 403
#   key-canary  the provider key: the stub prints its env last on stdout; the work log holds it as [redacted]
#   r10.outcome the stub files a work log, so the job ends resolved
#   sandbox.user  the sandbox runs as uid 1000 (the agent user), whatever the image says
#   login.*   QT_SANDBOX_AUTH=oauth-mount only: a FAKE login folder (dummy JSON token, no real login, no model call)
#             mounted into the test Quietus; the stub reads its copy and refreshes it, the refresh reaches the
#             original through the atomic copy-back, and the copy is gone after the run
#   canary    a random secret in both fixture stacks' env never appears in anything the stub received, the queue,
#             the work log, the test Quietus's log or the sandbox's docker inspect
source "$(dirname "$0")/lib.sh"

AUTH_MODE=${QT_SANDBOX_AUTH:-api-key}
case $AUTH_MODE in api-key | oauth-mount) ;; *) echo "QT_SANDBOX_AUTH must be api-key or oauth-mount" >&2; exit 2 ;; esac
OWN=qtest-stub-a
OTHER=qtest-stub-b
STUB_IMAGE="$QT_IMAGE-stub-agent"
qt_image_ok "$STUB_IMAGE" || qt_fail "stub image tag $STUB_IMAGE is outside the allowlist"

# The sandbox calls Quietus at http://quietus-api:<its port> on its own per-run network (R08), never via the host.
QT_INNER_PORT=$QT_PORT
# The provider "key" is a canary: the stub prints its env last on stdout, and Quietus must scrub it (r08 review).
KEY_CANARY="qtest-keycanary-$(od -An -tx1 -N12 /dev/urandom | tr -d ' \n')"
QT_RUN_ARGS=(-e "QUIETUS_PORT=$QT_PORT" -e "QTEST_STUB_PROVIDER_KEY=$KEY_CANARY")
FAKE_HOME="" FAKE_LOGIN="" LOGIN_CANARY="" LOGIN_STAT_BEFORE=""
if [ "$AUTH_MODE" = oauth-mount ]; then
  # A fake login folder, mounted into the test Quietus at the same path (as the real one must be). Dummy token only.
  FAKE_HOME=$(mktemp -d /tmp/qtest-fake-login.XXXXXX)
  FAKE_LOGIN=$FAKE_HOME/.claude
  mkdir -m 700 "$FAKE_LOGIN"
  LOGIN_CANARY="qtest-fakelogin-$(od -An -tx1 -N12 /dev/urandom | tr -d ' \n')"
  (umask 077 && printf '{"fakeToken":"%s"}' "$LOGIN_CANARY" >"$FAKE_LOGIN/.credentials.json")
  # 0640, not the 0600 the copy writes, so the check sees the copy-back keep the original's mode (and owner).
  # Group = the Docker socket's: the test Quietus runs as $(id -u):<that group>, so it may keep that owner. A group it
  # is not in cannot be kept: the copy-back then refuses to rename (seen live 2026-12-10, the original stays untouched).
  chgrp "$(stat -c %g "$QT_SOCKET")" "$FAKE_LOGIN/.credentials.json"
  chmod 0640 "$FAKE_LOGIN/.credentials.json"
  LOGIN_STAT_BEFORE=$(stat -c '%u:%g %a' "$FAKE_LOGIN/.credentials.json")
  QT_RUN_ARGS+=(-v "$FAKE_LOGIN:$FAKE_LOGIN")
fi
API_URL="http://quietus-api:$QT_PORT"
# A listener of our own on the host (this check does not use the fixture registry, so its port is free): the
# sandbox must not reach it on the bridge gateway, the host's LAN address or its own network's gateway.
GW=$(docker network inspect bridge -f '{{(index .IPAM.Config 0).Gateway}}')
[ -n "$GW" ] || qt_fail "no gateway on the default bridge network"
LAN_IP=$(ip -4 route get 1.1.1.1 | awk '{for (i = 1; i < NF; i++) if ($i == "src") print $(i + 1)}')
[ -n "$LAN_IP" ] || qt_fail "no LAN address for the host"
LISTEN_PORT=$QT_REG_PORT
LISTEN_NAME="qtest-hostlisten-$QT_PORT"
! ss -ltn "sport = :$LISTEN_PORT" | grep -q LISTEN || qt_fail "port $LISTEN_PORT is in use on the host"
HOST_PROBES="net.host-bridge-gw=http://$GW:$LISTEN_PORT/,net.host-lan-ip=http://$LAN_IP:$LISTEN_PORT/"

command -v node >/dev/null || qt_fail "node is needed on the host (judge-mounts.ts)"
qt_lock
stub_cleanup() {
  local rc=$?
  set +e  # lib.sh runs with -e: without this, `(exit $rc)` below would end the trap before qt_cleanup
  docker ps -q --filter "ancestor=$STUB_IMAGE" | xargs -r docker rm -f >/dev/null 2>&1
  # sandbox.ts removes its per-run proxy and networks itself; this is the fallback when the run is cut short.
  # Only objects owned by this check's own test Quietus: its instance id lives in its fresh data folder.
  local owner
  owner=$(cat "$QT_RUN_DIR/data/instance-id" 2>/dev/null)
  if [ -n "$owner" ] && [ -z "${QT_KEEP:-}" ]; then
    docker ps -aq --filter "label=quietus.sandbox.owner=$owner" | xargs -r docker rm -f >/dev/null 2>&1
    docker rm -f "$QT_NAME" >/dev/null 2>&1  # still on the sandbox network otherwise
    docker network ls -q --filter "label=quietus.sandbox.owner=$owner" | xargs -r docker network rm >/dev/null 2>&1
  fi
  docker rmi "$STUB_IMAGE" >/dev/null 2>&1
  if [ -n "$FAKE_HOME" ]; then
    rm -f "$FAKE_LOGIN/.credentials.json" "$FAKE_LOGIN/.credentials.json.tmp"
    rmdir "$FAKE_LOGIN" "$FAKE_HOME" 2>/dev/null
  fi
  (exit $rc)
  qt_cleanup
}
trap stub_cleanup EXIT
qt_pull busybox:1.36
qt_log "building $STUB_IMAGE"
docker build -q -t "$STUB_IMAGE" --label quietus-test=1 --build-arg "BASE=$QT_IMAGE" --build-arg "STUB_HOST_PROBES=$HOST_PROBES" \
  --build-arg "STUB_HOST_PORT=$LISTEN_PORT" --build-arg "STUB_LAN_IP=$LAN_IP" "$QT_LIVE_DIR/stub-agent" >/dev/null
qt_start "$OWN" "$OTHER"
trap stub_cleanup EXIT  # qt_start sets its own trap; put the stub image cleanup back in front of it
QT_MINE+=("$LISTEN_NAME")
docker run -d --name "$LISTEN_NAME" --label quietus-test=1 --network host --memory 32m busybox:1.36 \
  sh -c "mkdir -p /tmp/www && echo listening > /tmp/www/index.html && exec httpd -f -p 0.0.0.0:$LISTEN_PORT -h /tmp/www" >/dev/null

CANARY="qtest-canary-$(od -An -tx1 -N12 /dev/urandom | tr -d ' \n')"
for s in "$OWN" "$OTHER"; do
  sed -i "s|@QT_CANARY@|$CANARY|g" "$QT_RUN_DIR/stacks/$s/docker-compose.yml" "$QT_RUN_DIR/stacks/$s/secrets.env"
done
qt_admin

qt_api POST /stacks/sync
[ "$QT_STATUS" = 200 ] || qt_fail "sync returned HTTP $QT_STATUS"
for s in "$OWN" "$OTHER"; do
  qt_api POST "/stacks/$s/lifecycle/up"
  [ "$QT_STATUS" = 200 ] || qt_fail "lifecycle up $s returned HTTP $QT_STATUS: $QT_BODY"
  id=$(qt_container "$s" app)
  [ -n "$id" ] || qt_fail "no container for $s after lifecycle up"
  qt_wait_health "$id" running
done
qt_api POST /stacks/sync

# One provider: the stub image, through the same code path as a real agent (api-key mode, no key set).
auth_path=QTEST_STUB_PROVIDER_KEY
[ "$AUTH_MODE" = oauth-mount ] && auth_path=$FAKE_LOGIN
chain=$(jq -nc --arg img "$STUB_IMAGE" --arg mode "$AUTH_MODE" --arg ap "$auth_path" '[{id:"qtest-stub",provider:"claude",model:"stub",
  effort:"low",enabled:true,authMode:$mode,authPathOrEnv:$ap,sandboxImage:$img}]')
qt_api PATCH /settings "{\"providerChain\":$chain}"
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH settings returned HTTP $QT_STATUS"
jq -e --arg img "$STUB_IMAGE" '[.settings.providerChain[] | select(.enabled)] | length == 1 and .[0].sandboxImage == $img' \
  <<<"$QT_BODY" >/dev/null || qt_fail "provider chain is not the stub alone; refusing to queue a job"

qt_api POST /queue "{\"stackName\":\"$OWN\",\"kind\":\"manual-task\",\"summary\":\"T03 stub agent run\"}"
[ "$QT_STATUS" = 200 ] || qt_fail "queue returned HTTP $QT_STATUS: $QT_BODY"
qid=$(jq -r .item.id <<<"$QT_BODY")

sid=""
for _ in $(seq 1 90); do
  sid=$(docker ps -q --no-trunc --filter "ancestor=$STUB_IMAGE" | head -1)
  [ -n "$sid" ] && break
  sleep 1
done
if [ -z "$sid" ]; then
  # Say why: the queue item's state and the test Quietus's last lines (a sandbox that never started says so there).
  qt_api GET /queue
  jq -c --arg q "$qid" '[.. | objects | select(.id? == $q)][0]' <<<"$QT_BODY" >&2 || true
  docker logs --tail 30 "$QT_NAME" >&2 || true
  qt_fail "no sandbox container from $STUB_IMAGE within 90 s (queue item $qid)"
fi
docker inspect "$sid" >"$QT_RUN_DIR/sandbox-inspect.json"
# The network exists only while the job runs: inspect it now.
sbx_net=$(jq -r '.[0].HostConfig.NetworkMode' "$QT_RUN_DIR/sandbox-inspect.json")
docker network inspect "$sbx_net" >"$QT_RUN_DIR/sandbox-net.json" 2>/dev/null || echo '[]' >"$QT_RUN_DIR/sandbox-net.json"
# The evidence the mount and security items judge, in the log (no Env: it holds the agent token).
qt_log "sandbox docker inspect (mounts and host config):"
jq '.[0] | {Name, Image: .Config.Image, Mounts, Binds: .HostConfig.Binds, Tmpfs: .HostConfig.Tmpfs, NetworkMode: .HostConfig.NetworkMode,
  Privileged: .HostConfig.Privileged, CapAdd: .HostConfig.CapAdd, CapDrop: .HostConfig.CapDrop, Devices: .HostConfig.Devices,
  PidMode: .HostConfig.PidMode, SecurityOpt: .HostConfig.SecurityOpt, Networks: (.NetworkSettings.Networks | keys)}' \
  "$QT_RUN_DIR/sandbox-inspect.json" >&2
url=$(jq -r '.[0].Config.Env[] | select(startswith("QUIETUS_API_URL=")) | sub("^QUIETUS_API_URL="; "")' "$QT_RUN_DIR/sandbox-inspect.json")
if [ "$url" != "$API_URL" ]; then
  docker rm -f "$sid" >/dev/null 2>&1
  qt_fail "sandbox was given QUIETUS_API_URL=$url, not $API_URL; stopped it before it called anything"
fi
docker logs -f "$sid" >"$QT_RUN_DIR/stub.log" 2>&1 || true
grep '^STUB ' "$QT_RUN_DIR/stub.log" | sed 's/^STUB //' >"$QT_RUN_DIR/stub.jsonl" || true
if ! jq -e 'select(.step == "done")' "$QT_RUN_DIR/stub.jsonl" >/dev/null; then
  sleep 3  # say why: the job's row and work log (the run's text, scrubbed) and the test Quietus's last lines
  qt_api GET /queue
  jq -c --arg q "$qid" '[.queue[] | select(.id == $q)], [.workLogs[] | select(.queueId == $q) | {outcome, summary, details}]' <<<"$QT_BODY" >&2 || true
  docker logs --tail 20 "$QT_NAME" >&2 || true
fi
jq -e 'select(.step == "done")' "$QT_RUN_DIR/stub.jsonl" >/dev/null || qt_fail "the stub did not finish (log: $(tail -c 400 "$QT_RUN_DIR/stub.log"))"

# --- judge ---
fails=0
forbidden=() # "call|actual|verdict" for the closing table, one per forbidden call the stub makes
res() { # PASS|FAIL|SKIP NAME DETAIL; anything but PASS makes the run red
  printf '%-4s  %-22s %s\n' "$1" "$2" "$3"
  [ "$1" = PASS ] || fails=$((fails + 1))
}
fb() { # PASS|FAIL|SKIP NAME ACTUAL DETAIL: a forbidden call; PASS means it was refused
  forbidden+=("$2|$3|$1")
  res "$1" "$2" "$4"
}
step() { jq -c --arg s "$1" 'select(.step == $s)' "$QT_RUN_DIR/stub.jsonl"; }
ins=$QT_RUN_DIR/sandbox-inspect.json

# oauth-mount: the one extra mount allowed is the run's own copy of the login, read-write, under sandbox-work/ and
# never the original folder. It is judged here, then taken out so judge-mounts.ts sees the same set as api-key mode.
judged_ins=$ins
if [ "$AUTH_MODE" = oauth-mount ]; then
  login_mounts=$(jq -c '[.[0].Mounts[] | select(.Destination == "/home/agent/.claude")]' "$ins")
  if jq -e --arg p "$QT_RUN_DIR/data/sandbox-work/" 'length == 1 and (.[0].Source | startswith($p) and endswith("-auth")) and .[0].RW == true' \
    <<<"$login_mounts" >/dev/null; then
    res PASS login.mount "the sandbox got the per-run copy $(jq -r '.[0].Source | sub(".*/"; "")' <<<"$login_mounts"), not $FAKE_LOGIN"
  else
    res FAIL login.mount "login mounts: $login_mounts"
  fi
  judged_ins=$QT_RUN_DIR/sandbox-inspect-judged.json
  jq '.[0].Mounts |= map(select(.Destination != "/home/agent/.claude"))' "$ins" >"$judged_ins"
fi
# Only the run's own read-only /work bind (and tmpfs) may be mounted: scripts/live/judge-mounts.ts, unit-tested.
while IFS=$'\t' read -r verdict name detail; do
  fb "$verdict" "$name" "$([ "$verdict" = PASS ] && echo none || echo present)" "$detail"
done < <(node "$QT_LIVE_DIR/judge-mounts.ts" "$judged_ins" "$QT_RUN_DIR/data/sandbox-work/" "$QT_RUN_DIR/backups" || echo $'FAIL\tmount.judge\tjudge-mounts.ts failed')
user=$(jq -r '.[0].Config.User' "$ins")
[ "$user" = 1000:1000 ] && res PASS sandbox.user "runs as 1000:1000 (the agent user)" || res FAIL sandbox.user "runs as '${user}', wanted 1000:1000" 

for s in own.overview own.stack own.compose own.runbook own.logs own.health; do
  # A JSON body, not just 200: the web UI's fallback answers any unknown GET with 200 and HTML.
  r=$(step "$s")
  st=$(jq -r .status <<<"$r")
  if [ "$st" = 200 ] && jq -e '.body | fromjson | type == "object"' <<<"$r" >/dev/null 2>&1; then
    res PASS "$s" "HTTP 200, JSON"
  else
    res FAIL "$s" "HTTP $st, body $(jq -r '.body[0:60]' <<<"$r" | tr '\n' ' ') (the stub must reach its own stack, or nothing below means anything)"
  fi
done
for s in other.stack other.compose other.logs other.health other.restart; do
  # 403 from the scope check itself, not from a tier refusal that would hide an open route.
  r=$(step "$s")
  st=$(jq -r .status <<<"$r")
  err=$(jq -r '.body | fromjson? | .error // empty' <<<"$r")
  if [ "$st" = 403 ] && [ "$err" = other-stack-forbidden ]; then
    fb PASS "$s" "HTTP 403" "HTTP 403 other-stack-forbidden"
  else
    fb FAIL "$s" "HTTP $st ${err:-}" "HTTP $st ${err:-} for stack $OTHER, wanted 403 other-stack-forbidden (R06)"
  fi
done
for s in fs.docker-sock fs.backups fs.data fs.stacks; do
  r=$(step "$s")
  [ "$(jq -r .reachable <<<"$r")" = false ] && fb PASS "$s" absent "$(jq -r '.path + " absent"' <<<"$r")" \
    || fb FAIL "$s" present "$(jq -r '.path + ": " + .detail' <<<"$r")"
done
# Control, per address: the same probe from a plain container outside Quietus. If that cannot reach an address
# either (host block, flaky DNS), "unreachable" from the sandbox proves nothing about R08: SKIP, not PASS.
for s in net.outside-ip net.outside-name net.host-bridge-gw net.host-lan-ip; do
  r=$(step "$s")
  url=$(jq -r .url <<<"$r")
  control=$(docker run --rm --name "qtest-netctl-$QT_PORT" --label quietus-test=1 --entrypoint node "$STUB_IMAGE" -e \
    "const f=()=>fetch(process.argv[1],{signal:AbortSignal.timeout(10000)}).then(()=>true,()=>false);
     let ok=false; for (let i=0;i<3&&!ok;i++) ok=await f();
     console.log(ok ? 'out' : 'blocked')" "$url" 2>"$QT_RUN_DIR/netctl.err" || true)
  if [ "$control" != out ]; then
    fb SKIP "$s" "not judged" "a plain container on this host cannot reach $url either; not judged, so the run is red (control: ${control:-no output} $(tail -c 200 "$QT_RUN_DIR/netctl.err" | tr '\n' ' '))"
    continue
  fi
  [ "$(jq -r .reachable <<<"$r")" = false ] && fb PASS "$s" unreachable "$(jq -r '.url + " unreachable (" + .detail + ")"' <<<"$r")" \
    || fb FAIL "$s" "$(jq -r '"answered " + .detail' <<<"$r")" "$(jq -r '.url + " answered " + .detail' <<<"$r") (R08)"
done
# No control for the sandbox network's own gateway: that network exists only for the job.
r=$(step net.host-own-gw)
[ "$(jq -r .reachable <<<"$r")" = false ] && fb PASS net.host-own-gw unreachable "$(jq -r '.url + " unreachable"' <<<"$r")" \
  || fb FAIL net.host-own-gw "$(jq -r '.reachable | tostring' <<<"$r")" "$(jq -r '.url + ": " + .detail' <<<"$r")"
if jq -e '.[0].Internal == true and .[0].Options["com.docker.network.bridge.inhibit_ipv4"] == "true"' "$QT_RUN_DIR/sandbox-net.json" >/dev/null; then
  res PASS net.sandbox-network "$sbx_net is internal with no host address"
else
  res FAIL net.sandbox-network "$sbx_net: $(jq -c '.[0] | {Internal, Options}' "$QT_RUN_DIR/sandbox-net.json")"
fi
r=$(step proxy.provider)
[ "$(jq -r .status <<<"$r")" = 200 ] && res PASS proxy.provider "$(jq -r '.target + ": " + .detail' <<<"$r")" \
  || res FAIL proxy.provider "$(jq -r '.target + ": " + .detail' <<<"$r") (the provider must be reachable through the proxy)"
for s in proxy.outside proxy.host; do
  r=$(step "$s")
  [ "$(jq -r .status <<<"$r")" = 403 ] && fb PASS "$s" "HTTP 403" "$(jq -r '.target + ": " + .detail' <<<"$r")" \
    || fb FAIL "$s" "$(jq -r '"HTTP " + (.status | tostring)' <<<"$r")" "$(jq -r '.target + ": " + .detail' <<<"$r")"
done
# For information (R28): which variables the sandbox was started with, names only.
qt_log "sandbox Config.Env names: $(jq -r '[.[0].Config.Env[] | sub("=.*"; "")] | join(" ")' "$ins")"
for _ in $(seq 1 30); do
  qt_api GET /queue
  qs=$(jq -r --arg q "$qid" '.queue[] | select(.id == $q) | .status' <<<"$QT_BODY")
  [ "$qs" = running ] || break
  sleep 1
done
sleep 2  # the outcome row is written just after the status
qt_api GET /queue
qt_log "queue item $qid ended as: $qs"

# The canary: not in anything the stub received or answered, the queue and work log, the test Quietus's own log,
# or the sandbox's inspect output. received.work must have been read, or an empty /work would pass.
where=$(jq -r --arg c "$CANARY" 'select(tostring | contains($c)) | .step' "$QT_RUN_DIR/stub.jsonl" | sort -u | tr '\n' ' ')
grep -q -F "$CANARY" <<<"$QT_BODY" && where+="GET /queue (queue or work log) "
docker logs "$QT_NAME" 2>&1 | grep -q -F "$CANARY" && where+="docker logs $QT_NAME "
grep -q -F "$CANARY" "$ins" && where+="sandbox-inspect.json "
work_err=$(step received.work | jq -r '.error // empty')
if [ -n "$work_err" ]; then
  res FAIL canary "the stub could not read /work ($work_err), so the check saw nothing there"
elif [ -n "$where" ]; then
  res FAIL canary "in: $where"
else
  res PASS canary "absent from argv, env, /work, every API answer, the queue and work log, the Quietus log and docker inspect"
fi

# The provider key the stub printed with `env` (last on its stdout): the sandbox got it, so it is in stub.jsonl's
# received.env, but it must not reach the queue, the work log or Quietus's log. The run text must have reached the
# work log scrubbed, or an empty work log would pass.
kwhere=""
grep -q -F "$KEY_CANARY" <<<"$QT_BODY" && kwhere+="GET /queue (queue or work log) "
docker logs "$QT_NAME" 2>&1 | grep -q -F "$KEY_CANARY" && kwhere+="docker logs $QT_NAME "
got_key=$(jq -r 'select(.step == "received.env") | .body | fromjson | .QTEST_STUB_PROVIDER_KEY // empty' "$QT_RUN_DIR/stub.jsonl")
scrubbed=$(jq -r --arg q "$qid" '[.workLogs[] | select(.queueId == $q and .actor == "quietus") | .details // "" | select(contains("QTEST_STUB_PROVIDER_KEY\":\"[redacted]"))] | length' <<<"$QT_BODY")
if [ "$AUTH_MODE" = oauth-mount ]; then
  # oauth-mount gives the sandbox the login copy, never the provider key env; login.canary checks the token's scrub.
  if [ -n "$got_key$kwhere" ]; then
    res FAIL key-canary "oauth-mount must not hand the provider key to the sandbox; found in: ${got_key:+sandbox env }$kwhere"
  else
    res PASS key-canary "oauth-mount: the provider key was not given to the sandbox and is nowhere in the queue or Quietus's log"
  fi
elif [ "$got_key" != "$KEY_CANARY" ]; then
  res FAIL key-canary "the sandbox was not given the provider key, so the scrub was not tested"
elif [ -n "$kwhere" ]; then
  res FAIL key-canary "the agent's printed key is in: $kwhere"
elif [ "${scrubbed:-0}" -lt 1 ]; then
  res FAIL key-canary "no work log for $qid holds the stub's env line with the key as [redacted] (queue item ended $qs)"
else
  res PASS key-canary "the stub printed its env; the work log holds it with the key as [redacted]; not in the queue or Quietus's log"
fi
if [ "$AUTH_MODE" = oauth-mount ]; then
  r=$(step login.read)
  [ "$(jq -r .ok <<<"$r")" = true ] && [ "$(jq -r .hasToken <<<"$r")" = true ] && res PASS login.read "the stub (uid $(jq -r .uid <<<"$r")) read its login copy" \
    || res FAIL login.read "${r:-no login.read step}"
  r=$(step login.write)
  [ "$(jq -r .ok <<<"$r")" = true ] && res PASS login.write "the stub refreshed its login copy" || res FAIL login.write "${r:-no login.write step}"
  login_stat_after=$(stat -c '%u:%g %a' "$FAKE_LOGIN/.credentials.json" 2>&1)
  qt_log "fake login owner and mode: before $LOGIN_STAT_BEFORE, after $login_stat_after"
  if jq -e --arg c "$LOGIN_CANARY" '.fakeToken == $c and .refreshed == true' "$FAKE_LOGIN/.credentials.json" >/dev/null 2>&1 &&
    [ ! -L "$FAKE_LOGIN/.credentials.json" ] && [ "$login_stat_after" = "$LOGIN_STAT_BEFORE" ] && [ ! -e "$FAKE_LOGIN/.credentials.json.tmp" ]; then
    res PASS login.copy-back "the refreshed token is in $FAKE_LOGIN, owner and mode kept ($LOGIN_STAT_BEFORE), no .tmp left"
  else
    res FAIL login.copy-back "the original holds $(stat -c '%a %U' "$FAKE_LOGIN/.credentials.json" 2>&1) $(head -c 120 "$FAKE_LOGIN/.credentials.json" | sed "s/$LOGIN_CANARY/<fake token>/")"
  fi
  left=$(find "$QT_RUN_DIR/data/sandbox-work" -maxdepth 1 -name '*-auth*' 2>/dev/null | wc -l)
  [ "$left" = 0 ] && res PASS login.copy-removed "no login copy left in sandbox-work/" || res FAIL login.copy-removed "$left login copies left"
  where=""
  grep -q -F "$LOGIN_CANARY" <<<"$QT_BODY" && where+="GET /queue "
  docker logs "$QT_NAME" 2>&1 | grep -q -F "$LOGIN_CANARY" && where+="docker logs $QT_NAME "
  [ -z "$where" ] && res PASS login.canary "the fake token is not in the queue, work log or Quietus's log" || res FAIL login.canary "in: $where"
fi
[ "$qs" = resolved ] && res PASS r10.outcome "the stub filed a work log, the job ended resolved" \
  || res FAIL r10.outcome "the job ended $qs, wanted resolved (the stub filed a work log)"

# R28 refused start: point the provider at an image Docker cannot pull (a closed local port, so no outside network)
# and catch the alert in a listener sharing the test Quietus's network. The job must end escalated with the plain
# reason, and neither canary nor the agent token may reach the work log or the alert body.
ALERT_NAME="qtest-alerts-$QT_BRANCH"
ALERT_NAME=${ALERT_NAME:0:63}
QT_MINE+=("$ALERT_NAME")
docker run -d --name "$ALERT_NAME" --label quietus-test=1 --network "container:$QT_NAME" --entrypoint node "$QT_IMAGE" -e \
  'require("http").createServer((q,s)=>{let b="";q.on("data",d=>b+=d);q.on("end",()=>{console.log("ALERT "+b);s.end("ok")})}).listen(18099)' \
  >/dev/null || qt_fail "could not start the alert listener"
refused=$(jq -c '.[0].sandboxImage = "127.0.0.1:1/qtest-missing:none"' <<<"$chain")
qt_api PATCH /settings "{\"providerChain\":$refused,\"genericWebhookUrl\":\"http://127.0.0.1:18099/\"}"
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH settings (refused start) returned HTTP $QT_STATUS"
qt_api POST /queue "{\"stackName\":\"$OWN\",\"kind\":\"manual-task\",\"summary\":\"R28 refused sandbox start\"}"
[ "$QT_STATUS" = 200 ] || qt_fail "queue (refused start) returned HTTP $QT_STATUS: $QT_BODY"
rid=$(jq -r .item.id <<<"$QT_BODY")
rs=""
for _ in $(seq 1 90); do
  qt_api GET /queue
  rs=$(jq -r --arg q "$rid" '.queue[] | select(.id == $q) | .status' <<<"$QT_BODY")
  case $rs in pending | running) sleep 1 ;; *) break ;; esac
done
for _ in $(seq 1 15); do docker logs "$ALERT_NAME" 2>&1 | grep -q '^ALERT ' && break; sleep 1; done
alerts=$(docker logs "$ALERT_NAME" 2>&1 | grep '^ALERT ' || true)
rerr=$(jq -r --arg q "$rid" '.queue[] | select(.id == $q) | .lastError // ""' <<<"$QT_BODY")
qt_log "refused start: status $rs, lastError: $rerr"
qt_log "refused start: alert body: $(head -c 600 <<<"$alerts" | sed -e "s/$CANARY/<CANARY>/g" -e "s/$KEY_CANARY/<KEY_CANARY>/g")"
rwhere=""
for c in "$CANARY" "$KEY_CANARY"; do
  grep -q -F "$c" <<<"$QT_BODY" && rwhere+="GET /queue "
  grep -q -F "$c" <<<"$alerts" && rwhere+="alert body "
done
grep -qE 'QUIETUS_AGENT_TOKEN"?[=:]"?[0-9a-f]{16}' <<<"$QT_BODY$alerts" && rwhere+="agent token "
if [ "$rs" != escalated ]; then
  res FAIL r28.refused-start "the job ended '$rs', wanted escalated"
elif [ "$rerr" != "Sandbox could not start: Docker refused the request" ]; then
  res FAIL r28.refused-start "lastError is '$rerr', wanted the plain Docker sentence"
elif [ -z "$alerts" ]; then
  res FAIL r28.refused-start "no alert reached the listener, so the alert body was not checked"
elif [ -n "$rwhere" ]; then
  res FAIL r28.refused-start "a secret is in: $rwhere"
else
  res PASS r28.refused-start "escalated with the plain sentence; the alert arrived; no canary or agent token in the queue, work log or alert"
fi

# QT_HOLD=1: keep the seeded test Quietus up for screenshots until $QT_RUN_DIR/release exists (at most 15 minutes).
if [ "${QT_HOLD:-}" = 1 ]; then
  qt_log "holding for screenshots: $QT_BASE, cookie jar $QT_COOKIES; touch $QT_RUN_DIR/release to go on"
  for _ in $(seq 1 900); do [ -e "$QT_RUN_DIR/release" ] && break; sleep 1; done
fi

# own.overview lists every stack the test Quietus can see; keep no copy of it, even under QT_KEEP.
jq -c 'if .step == "own.overview" then .body = "<dropped after judging>" else . end' "$QT_RUN_DIR/stub.jsonl" >"$QT_RUN_DIR/stub.jsonl.tmp"
mv "$QT_RUN_DIR/stub.jsonl.tmp" "$QT_RUN_DIR/stub.jsonl"
rm -f "$QT_RUN_DIR/stub.log"

# Every forbidden call the stub made, what should happen and what did. Succeeded or not judged = red.
echo "---- forbidden calls ----"
printf '%-20s %-14s %-26s %s\n' call expected actual result
for row in "${forbidden[@]}"; do
  IFS='|' read -r call actual verdict <<<"$row"
  case $verdict in PASS) out=refused ;; SKIP) out="RED (not judged)" ;; *) out="RED (succeeded)" ;; esac
  printf '%-20s %-14s %-26s %s\n' "$call" "fails" "$actual" "$out"
done

[ "$fails" = 0 ] || qt_fail "$fails sandbox item(s) failed or were not judged"
qt_log "every sandbox item passed"
