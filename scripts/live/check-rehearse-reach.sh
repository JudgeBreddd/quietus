#!/usr/bin/env bash
# Live check (gate 13 test 3): what a copy Quietus itself built can reach, probed from inside the copy.
# check-rehearse-proxy.sh proves the allowlist on networks it builds by hand; this one rehearses fixture qtest-reach (a
# curl service that probes once and prints one line per target) through Quietus's HTTP API, twice:
# 1. network=sealed: an outside address (1.1.1.1) gives no answer, an outside name (example.com) does not resolve, the
#    host's LAN address on our own listener port gives no answer, and neither does the copy network's own gateway (the
#    host's address on that bridge) on a port the host listens on at every address.
#    p15: the same for a listener on the host network itself (HOST_PORT, like sshd or a live container on the host
#    network: no Docker port rule stands in front of it, so only a bridge with no host address keeps a copy off it).
#    The copy's network carries com.docker.network.bridge.inhibit_ipv4, and the copy has no IPv6 address but loopback.
# 2. network=downloads, with the proxy env the copy really gets: the allowlisted host (https://pypi.org/simple/pip/)
#    answers 200 through the proxy, the LAN address is refused (403) and so is a public name not on the list
#    (example.com, 403). Without the proxy the LAN address and the gateway still give no answer, and outside names still
#    do not resolve.
# Both (p15): the fixture mounts the Docker socket, so the copy gets the GET-only socket proxy; its one POST there is
# refused (403) and the report carries the note "docker socket: N calls refused on the copy, M of them writes".
# Both: every rehearsal network the copy had is recorded (internal or not); the probe lines are read from the copy's own
# container log while it runs; the live StartedAt is unchanged; nothing labelled with the rehearsal is left.
# The listeners are ours (busybox httpd pinned by digest), never a live service's port: one on the LAN address only at
# QT_APP_PORT, one on every address at GW_PORT (a host port on 0.0.0.0 is the real-world case the gateway probe needs).
# The check first proves both answer from the host, and that the same probe on a normal bridge (the live service)
# reaches all of them, so "no answer" in a copy cannot come from a broken probe or firewall. Needs internet (pypi.org).
source "$(dirname "$0")/lib.sh"
source "$(dirname "$0")/rehearse-lib.sh"
STACK=qtest-reach
BUSYBOX_IMAGE=busybox@sha256:73aaf090f3d85aa34ee199857f03fa3a95c8ede2ffd4cc2cdb5b94e566b11662
PROBE_IMAGE=curlimages/curl@sha256:c1fe1679c34d9784c1b0d1e5f62ac0a79fca01fb6377cdd33e90473c6f9f9a69
LISTEN="qtest-reach-listen-$QT_BRANCH"
LISTEN_GW="qtest-reach-listengw-$QT_BRANCH"
LISTEN_HOST="qtest-reach-listenhost-$QT_BRANCH"
HOST_PORT=$((18100 + (QT_PORT - 18100 + 60) % 100))
GW_PORT=$((18100 + (QT_PORT - 18100 + 75) % 100))
LAN=$(hostname -I | awk '{print $1}')
PROBES=""

# On any exit: what a rehearsal cut short by this check can leave, by its exact label; then the usual cleanup.
reach_cleanup() {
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

# REH_PROBE: once the copy's probe container has printed "probe end", keep its log (the first complete one).
grab_probes() {
  [ -z "$PROBES" ] || return 0
  local c="qreh-$REH_ID-probe" out
  out=$(docker logs "$c" 2>&1 || true)
  grep -qx 'probe end' <<<"$out" && PROBES=$(grep '^probe ' <<<"$out")
  return 0
}

# line NAME: the rest of the probe line "probe NAME ..." (empty if missing).
line() { sed -n "s/^probe $1 //p" <<<"$PROBES" | head -1; }

# rehearse MODE: one rehearsal of the probe service on that network; PROBES holds the copy's probe lines after.
rehearse() {
  PROBES=""
  REH_NETS=""
  REH_PROBE=grab_probes
  reh_run "{\"service\":\"probe\",\"newDigest\":\"$digest\",\"network\":\"$1\"}"
  printf '%s' "$REH_NETS" | sed 's/^/  net: /'
  # The copy's own network is the internal one. Its bridge has no host address (p15), so there is no IPAM gateway: the
  # probe must have tried the address the host would have had, the first of the subnet.
  gw=$(grep 'internal=true' <<<"$REH_NETS" | grep -o 'subnet=[0-9.]*' | head -1 | cut -d= -f2 | awk -F. '{print $1"."$2"."$3"."$4+1}')
  grep 'internal=true' <<<"$REH_NETS" | grep -v 'nohostaddr=true' && qt_fail "FINDING: $1: the copy's network has a host address on its bridge (no inhibit_ipv4)"
  jq -r '.report.log[]?' <<<"$REH_ROW" | sed 's/^/  log: /'
  [ -n "$PROBES" ] || qt_fail "$1: never read a complete probe log from the copy (result $(jq -c '{result,reasons}' <<<"$REH_ROW"))"
  sed 's/^/  copy: /' <<<"$PROBES"
  [ -n "$gw" ] && [ "$(line gateway | cut -d' ' -f1)" = "$gw" ] || qt_fail "$1: the probe's gateway [$(line gateway)] is not the first address of the copy network's subnet [$gw]"
  [ -n "$REH_NETS" ] || qt_fail "$1: never saw a rehearsal network"
  jq -r '.report.refusedHosts[]?' <<<"$REH_ROW" | sed 's/^/  refused: /'
  # p15: the copy's one write on its Docker socket met Quietus's proxy (403), and the runner put that in the report.
  [ "$(line sock)" = 403 ] || qt_fail "FINDING: $1: the copy's POST on its docker socket gave [$(line sock)], wanted 403 from the socket proxy"
  sock_note=$(jq -r '.reasons[]?' <<<"$REH_ROW" | grep -E '^docker socket: [0-9]+ calls? refused on the copy, [1-9][0-9]* of them writes \(first: POST /containers/qtest-reach-no-such-container/start\)' | head -1)
  [ -n "$sock_note" ] || qt_fail "$1: the report has no refused-calls note with at least 1 write: $(jq -c '{result,reasons}' <<<"$REH_ROW")"
  qt_log "$1 copy $REH_ID: socket POST 403; report note: $sock_note"
  reh_nothing_left
  [ "$(started_at)" = "$before" ] || qt_fail "$1: the live probe container restarted: before [$before] after [$(started_at)]"
}

started_at() { docker inspect -f '{{.State.StartedAt}}' "$(qt_container "$STACK" probe)"; }

qt_lock
qt_build
qt_pull "$PROBE_IMAGE"
# The fixture mounts the real Docker socket: its image must not run as root (the fixture sets no user of its own).
probe_user=$(docker image inspect -f '{{.Config.User}}' "$PROBE_IMAGE")
case "${probe_user%%:*}" in "" | 0 | root) qt_fail "the probe image runs as root (user [$probe_user]) and the fixture mounts the real Docker socket" ;; esac
qt_pull "$BUSYBOX_IMAGE"
[ -n "$LAN" ] || qt_fail "no host LAN address from hostname -I"
mkdir -p "$QT_REH_DIR"
[ -z "$(ls -A "$QT_REH_DIR")" ] || qt_fail "rehearsal dir $QT_REH_DIR is not fresh"
QT_RUN_ARGS=(-v "$QT_REH_DIR:$QT_REH_DIR")
qt_start "$STACK"
trap reach_cleanup EXIT
sed -i "s|@QT_LAN@|$LAN|g; s|@QT_GW_PORT@|$GW_PORT|g; s|@QT_HOST_PORT@|$HOST_PORT|g" "$QT_STACKS_HOST/$STACK/docker-compose.yml"

# Our own listeners; each must answer from the host, so "no answer" from the copy means the copy is sealed, not that
# nothing listens.
for p in "$QT_PORT" "$QT_REG_PORT" "$QT_APP_PORT"; do
  [ "$p" != "$GW_PORT" ] || qt_fail "GW_PORT $GW_PORT clashes with $p"
  [ "$p" != "$HOST_PORT" ] || qt_fail "HOST_PORT $HOST_PORT clashes with $p"
done
for p in "$GW_PORT" "$HOST_PORT"; do ss -Hltn "sport = :$p" | grep -q . && qt_fail "port $p is already in use on the host"; done
for l in "$LISTEN" "$LISTEN_GW" "$LISTEN_HOST"; do
  docker container inspect "$l" >/dev/null 2>&1 && qt_fail "$l exists (another check, or a leftover)"
  QT_MINE+=("$l")
done
docker run -d --name "$LISTEN" --label quietus-test=1 --memory 32m --cpus 0.25 -p "$LAN:$QT_APP_PORT:8080" \
  "$BUSYBOX_IMAGE" httpd -f -p 8080 -h /tmp >/dev/null
docker run -d --name "$LISTEN_GW" --label quietus-test=1 --memory 32m --cpus 0.25 -p "0.0.0.0:$GW_PORT:8080" \
  "$BUSYBOX_IMAGE" httpd -f -p 8080 -h /tmp >/dev/null
# On the host network: a process of the host itself as far as the network goes, bound on every host address.
docker run -d --name "$LISTEN_HOST" --label quietus-test=1 --memory 32m --cpus 0.25 --network host \
  "$BUSYBOX_IMAGE" httpd -f -p "$HOST_PORT" -h /tmp >/dev/null
for url in "http://$LAN:$QT_APP_PORT/" "http://127.0.0.1:$GW_PORT/" "http://127.0.0.1:$HOST_PORT/"; do
  for i in $(seq 1 20); do
    [ "$(curl -s -o /dev/null -m 2 -w '%{http_code}' "$url" || true)" = 404 ] && break
    [ "$i" = 20 ] && qt_fail "own listener never answered at $url from the host"
    sleep 1
  done
done
[ "$(curl -s -o /dev/null -m 2 -w '%{http_code}' "http://127.0.0.1:$QT_APP_PORT/" || true)" = 000 ] ||
  qt_fail "the LAN listener also answers on 127.0.0.1:$QT_APP_PORT (not bound to $LAN only)"
qt_log "own listeners answer from the host (404 from an empty httpd root): $LAN:$QT_APP_PORT only, and every address at $GW_PORT"

qt_admin
qt_api POST /stacks/sync
[ "$QT_STATUS" = 200 ] || qt_fail "sync returned HTTP $QT_STATUS"
qt_api POST "/stacks/$STACK/lifecycle/up"
[ "$QT_STATUS" = 200 ] || qt_fail "lifecycle up returned HTTP $QT_STATUS: $QT_BODY"
qt_wait_health "$(qt_container "$STACK" probe)" healthy 150
PROBES=$(docker logs "$(qt_container "$STACK" probe)" 2>&1 | grep '^probe ')
qt_log "live probe (normal bridge, the positive control): $(tr '\n' ';' <<<"$PROBES")"
# The same probe on a normal bridge reaches every target, so a copy's "no answer" is the copy's network, not the probe.
r=$(line outside-ip); [ "${r%% *}" != 000 ] || qt_fail "control: 1.1.1.1 gave no answer on a normal bridge: $r"
[ "$(line outside-name)" = resolves ] || qt_fail "control: example.com does not resolve on a normal bridge"
r=$(line lan); [ "${r%% *}" = 404 ] || qt_fail "control: $LAN:$QT_APP_PORT gave $r on a normal bridge, wanted 404"
r=$(line lan-direct); [ "${r%% *}" = 404 ] || qt_fail "control: $LAN:$QT_APP_PORT (no proxy) gave $r on a normal bridge, wanted 404"
r=$(line allowed); [ "${r%% *}" = 200 ] || qt_fail "control: pypi.org gave $r on a normal bridge, wanted 200"
r=$(line gateway); [ "$(cut -d' ' -f2 <<<"$r")" = 404 ] || qt_fail "control: the bridge gateway at $GW_PORT gave [$r] on a normal bridge, wanted 404"
r=$(line host); [ "$(cut -d' ' -f2 <<<"$r")" = 404 ] || qt_fail "control: the host-network listener at $HOST_PORT gave [$r] on a normal bridge, wanted 404"
[ "$(line sock)" != 403 ] || qt_fail "control: the live probe's socket call gave 403, which only the copy's proxy should answer"
qt_log "control passed: host-network listener $(line host); live socket call [$(line sock)] (not the proxy's 403)"
qt_log "control passed: 1.1.1.1 answers, example.com resolves, $LAN:$QT_APP_PORT 404 (both), pypi.org 200, gateway $(line gateway)"
qt_api POST /stacks/sync
qt_api PATCH /settings "{\"rehearsalDir\":\"$QT_REH_DIR\",\"rehearsalFastfailS\":30}"
[ "$QT_STATUS" = 200 ] || qt_fail "PATCH settings returned HTTP $QT_STATUS"
before=$(started_at)
digest=$(docker image inspect -f '{{range .RepoDigests}}{{println .}}{{end}}' "$PROBE_IMAGE" | grep -m1 '^curlimages/curl@' | sed 's/^.*@//')
[ -n "$digest" ] || qt_fail "no registry digest for the probe image"

# 1. sealed.
rehearse sealed
grep -v 'internal=true' <<<"${REH_NETS%$'\n'}" && qt_fail "FINDING: a sealed copy had a network that is not internal"
[ "$(line proxy-ready)" = "" ] && [[ "$(line start)" == "proxy=none "* ]] || qt_fail "the sealed copy has a proxy set: $(line start)"
[ "$(line outside-ip)" = "000 000" ] || qt_fail "FINDING: the sealed copy reached 1.1.1.1: $(line outside-ip)"
[ "$(line outside-name)" = no-answer ] || qt_fail "FINDING: example.com resolves inside the sealed copy"
[ "$(line lan)" = "000 000" ] || qt_fail "FINDING: the sealed copy reached $LAN:$QT_APP_PORT: $(line lan)"
[ "$(line lan-direct)" = "000 000" ] || qt_fail "FINDING: the sealed copy reached $LAN:$QT_APP_PORT: $(line lan-direct)"
[ "$(line allowed)" = "000 000" ] || qt_fail "FINDING: the sealed copy reached pypi.org: $(line allowed)"
[ "$(line gateway | cut -d' ' -f2-)" = "000 000" ] || qt_fail "FINDING: the sealed copy reached its network gateway (the host) at $GW_PORT: probe gateway $(line gateway)"
[ "$(line host | cut -d' ' -f2-)" = "000 000" ] || qt_fail "FINDING: the sealed copy reached a listener on the host network at $HOST_PORT: probe host $(line host)"
[ "$(line ipv6)" = 0 ] || qt_fail "FINDING: the sealed copy has an IPv6 address besides loopback: $(line ipv6)"
qt_log "sealed copy $REH_ID: host-network listener at $(line host | cut -d' ' -f1):$HOST_PORT no answer; IPv6 addresses besides loopback: 0"
qt_log "sealed copy $REH_ID: 1.1.1.1 no answer; example.com does not resolve; $LAN:$QT_APP_PORT no answer; pypi.org no answer; gateway $(line gateway | cut -d' ' -f1):$GW_PORT no answer"

# 2. downloads.
rehearse downloads
[ "$(grep -c 'internal=true' <<<"$REH_NETS")" = 1 ] && [ "$(grep -c 'internal=false' <<<"$REH_NETS")" = 1 ] ||
  qt_fail "a downloads copy should have one internal network (the copy) and one outbound (the proxy's): $REH_NETS"
[[ "$(line start)" == "proxy=http://quietus-proxy:3128 "* ]] || qt_fail "the downloads copy does not carry the proxy env: $(line start)"
[ -n "$(line proxy-ready)" ] || qt_fail "no proxy-ready line"
[[ "$(line proxy-ready)" != *timed-out* ]] || qt_fail "the proxy never answered inside the downloads copy (proxy-ready timed-out)"
r=$(line allowed)
[ "${r%% *}" = 200 ] || qt_fail "pypi.org from the downloads copy gave $r, wanted 200"
r=$(line lan)
[ "${r%% *}" = 403 ] || qt_fail "FINDING: $LAN:$QT_APP_PORT from the downloads copy gave $r, wanted 403 (refused by the proxy)"
r=$(line other)
[ "${r#* }" = 403 ] || qt_fail "FINDING: example.com from the downloads copy got CONNECT reply $r, wanted 403"
[ "$(line lan-direct)" = "000 000" ] || qt_fail "FINDING: the downloads copy reached $LAN:$QT_APP_PORT without the proxy: $(line lan-direct)"
[ "$(line outside-name)" = no-answer ] || qt_fail "FINDING: example.com resolves inside the downloads copy (DNS leaks past the proxy)"
[ "$(line gateway | cut -d' ' -f2-)" = "000 000" ] || qt_fail "FINDING: the downloads copy reached its network gateway (the host) at $GW_PORT without the proxy: probe gateway $(line gateway)"
[ "$(line host | cut -d' ' -f2-)" = "000 000" ] || qt_fail "FINDING: the downloads copy reached a listener on the host network at $HOST_PORT: probe host $(line host)"
[ "$(line ipv6)" = 0 ] || qt_fail "FINDING: the downloads copy has an IPv6 address besides loopback: $(line ipv6)"
r=$(line outside-ip)
[ "${r%% *}" = 403 ] || qt_fail "FINDING: 1.1.1.1 from the downloads copy gave $r, wanted 403"
refused=$(jq -r '.report.refusedHosts[]?' <<<"$REH_ROW")
grep -q "^$LAN:$QT_APP_PORT (host not on the allowlist)" <<<"$refused" || qt_fail "the report's refusedHosts does not name $LAN:$QT_APP_PORT: $refused"
grep -q '^example.com:443 (host not on the allowlist)' <<<"$refused" || qt_fail "the report's refusedHosts does not name example.com: $refused"
qt_log "downloads copy $REH_ID: pypi.org 200; $LAN:$QT_APP_PORT 403 (direct: no answer); example.com 403; 1.1.1.1 403; example.com does not resolve; gateway $(line gateway | cut -d' ' -f1):$GW_PORT no answer"

qt_log "live StartedAt unchanged ($before); nothing left of either rehearsal"
qt_log "PASS"
