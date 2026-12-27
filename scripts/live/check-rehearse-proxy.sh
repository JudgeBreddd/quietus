#!/usr/bin/env bash
# Live check (C01 branch 2): the rehearsal allowlist proxy from the image under test, on real Docker networks.
# Layout as a `downloads` copy gets it: a client on an internal network, the proxy on that network plus an
# outbound bridge. Needs T01's scripts/live/lib.sh and internet access (pypi.org).
# 1. Through the proxy, an allowlisted host answers (https://pypi.org/simple/pip/ -> 200).
# 2. A LAN IP as the host is refused (403), and so is an allowlisted name that resolves to a LAN address
#    (the proxy container maps files.pythonhosted.org to 192.168.1.1: resolve-then-check).
# 3. Without the proxy the client reaches nothing (internal network), and an outside name does not resolve.
# 4. The internal network cannot reach a port the host really listens on (our own listener on QT_PORT,
#    published on all addresses) at the network gateway, docker0's gateway or the host's address.
# 5. The proxy logged one JSON line per decision, refusals included.
# 6. A public name not on the allowlist (example.com) is refused (403) and the decision log says why.
# Everything it makes is named qtest-reh-* and labelled quietus-test=1; cleanup removes only those by name.
source "$(dirname "$0")/lib.sh"

# Pinned by digest (curl 8.11.1, busybox 1.36), so a moved tag cannot change what the check runs.
CLIENT_IMAGE=curlimages/curl@sha256:c1fe1679c34d9784c1b0d1e5f62ac0a79fca01fb6377cdd33e90473c6f9f9a69
BUSYBOX_IMAGE=busybox@sha256:73aaf090f3d85aa34ee199857f03fa3a95c8ede2ffd4cc2cdb5b94e566b11662
NET_IN="qtest-reh-in-$QT_BRANCH"
NET_OUT="qtest-reh-out-$QT_BRANCH"
PROXY="qtest-reh-proxy-$QT_BRANCH"
CLIENT="qtest-reh-client-$QT_BRANCH"
LISTEN="qtest-reh-listen-$QT_BRANCH"
QT_NETS=()

rh_cleanup() {
  local rc=$?
  set +e
  if [ -z "${QT_KEEP:-}" ]; then
    [ ${#QT_MINE[@]} -eq 0 ] || docker rm -f "${QT_MINE[@]}" >/dev/null 2>&1
    [ ${#QT_NETS[@]} -eq 0 ] || docker network rm "${QT_NETS[@]}" >/dev/null 2>&1
  fi
  (exit $rc)
  qt_cleanup
}

qt_lock
trap rh_cleanup EXIT
# Always build: an image left from an earlier run of this branch may be older than the code under test.
qt_build
qt_log "head $(git -C "$QT_REPO" rev-parse HEAD) image $QT_IMAGE $(docker image inspect -f '{{.Id}}' "$QT_IMAGE")"
qt_pull "$CLIENT_IMAGE"
qt_pull "$BUSYBOX_IMAGE"

for n in "$NET_IN" "$NET_OUT" "$PROXY" "$CLIENT" "$LISTEN"; do
  docker container inspect "$n" >/dev/null 2>&1 && qt_fail "$n exists as a container (another check, or a leftover)"
  docker network inspect "$n" >/dev/null 2>&1 && qt_fail "$n exists as a network (another check, or a leftover)"
done
QT_NETS+=("$NET_IN")
docker network create --internal --label quietus-test=1 "$NET_IN" >/dev/null
QT_NETS+=("$NET_OUT")
docker network create --label quietus-test=1 "$NET_OUT" >/dev/null

QT_MINE+=("$PROXY")
docker run -d --name "$PROXY" --label quietus-test=1 --memory 128m --cpus 0.5 --pids-limit 64 \
  --read-only --cap-drop ALL --security-opt no-new-privileges:true \
  --network "$NET_IN" --network-alias quietus-proxy \
  --add-host files.pythonhosted.org:192.168.1.1 \
  -e QREH_ALLOW=pypi.org,files.pythonhosted.org -e QREH_PORT=3128 \
  --entrypoint node "$QT_IMAGE" dist/server/rehearsal/proxy.js >/dev/null
docker network connect "$NET_OUT" "$PROXY"

# client ARGS...: one curl on the internal network; prints the HTTP code ("000" when nothing answered).
client() {
  docker run --rm --name "$CLIENT" --label quietus-test=1 --memory 64m --cpus 0.5 --network "$NET_IN" \
    "$CLIENT_IMAGE" -sS -o /dev/null -w '%{http_code}' -m 15 "$@" 2>/dev/null || true
}
# client_connect ARGS...: the same, but prints the proxy's reply to CONNECT (an https request it refused).
client_connect() {
  docker run --rm --name "$CLIENT" --label quietus-test=1 --memory 64m --cpus 0.5 --network "$NET_IN" \
    "$CLIENT_IMAGE" -sS -o /dev/null -w '%{http_connect}' -m 15 "$@" 2>/dev/null || true
}
QT_MINE+=("$CLIENT")
P=http://quietus-proxy:3128

for i in $(seq 1 20); do
  [ "$(client -x "$P" http://192.0.2.1/)" = 403 ] && break
  [ "$i" = 20 ] && qt_fail "proxy never answered on $P"
  sleep 1
done

# A small page (the /simple/ index is tens of MB). Three tries: outbound from a fresh bridge was flaky on the
# test host (a CDN edge now and then never answered); the proxy itself already falls through dead addresses.
for i in 1 2 3; do
  code=$(client -x "$P" https://pypi.org/simple/pip/)
  [ "$code" = 200 ] && break
  qt_log "pypi.org try $i gave $code; the proxy's failed connects so far (timeout vs refusal):"
  docker logs "$PROXY" 2>&1 | grep '"kind":"connect-try"' >&2 || qt_log "  (none: the proxy connected, the failure is after the tunnel opened)"
done
[ "$code" = 200 ] || qt_fail "pypi.org through the proxy gave $code three times, wanted 200"
qt_log "allowlisted host through the proxy: 200"

code=$(client -x "$P" http://192.168.1.1/)
[ "$code" = 403 ] || qt_fail "a LAN IP through the proxy gave $code, wanted 403"
code=$(client_connect -x "$P" https://files.pythonhosted.org/)
[ "$code" = 403 ] || qt_fail "an allowlisted name resolving to a LAN address got CONNECT reply $code, wanted 403"
qt_log "LAN IP and LAN-resolving name refused: 403"

# A public name that is simply not on the allowlist: refused before any lookup.
code=$(client_connect -x "$P" https://example.com/)
[ "$code" = 403 ] || qt_fail "example.com (not on the allowlist) got CONNECT reply $code, wanted 403"
qt_log "public name not on the allowlist (example.com) refused: 403"

code=$(client --noproxy '*' https://pypi.org/simple/pip/)
[ "$code" = 000 ] || qt_fail "the client reached pypi.org without the proxy (HTTP $code): the network is not sealed"
qt_log "direct connection without the proxy: no answer"

# DNS must not leak either: Docker's resolver on an internal network must not forward outside names.
if timeout 30 docker run --rm --name "$CLIENT" --label quietus-test=1 --memory 64m --cpus 0.5 --network "$NET_IN" \
  --entrypoint nslookup "$CLIENT_IMAGE" example.com >/dev/null 2>&1; then
  qt_fail "FINDING: nslookup example.com answered from the internal network: DNS leaks out"
fi
qt_log "DNS for an outside name from the internal network: no answer"

# `internal: true` must also seal the host itself: a port published on all host addresses (our own
# listener, never a live service's) must not answer at the internal network's gateway, docker0's gateway
# or the host's first address.
QT_MINE+=("$LISTEN")
docker run -d --name "$LISTEN" --label quietus-test=1 --memory 32m --cpus 0.25 -p "0.0.0.0:$QT_PORT:8080" \
  "$BUSYBOX_IMAGE" httpd -f -p 8080 -h /tmp >/dev/null
for i in $(seq 1 20); do
  curl -s -o /dev/null -m 2 "http://127.0.0.1:$QT_PORT/" && break
  [ "$i" = 20 ] && qt_fail "own listener on host port $QT_PORT never answered from the host"
  sleep 1
done
targets="$(docker network inspect -f '{{range .IPAM.Config}}{{.Gateway}} {{end}}' "$NET_IN")"
targets+=" $(docker network inspect -f '{{range .IPAM.Config}}{{.Gateway}} {{end}}' bridge)"
targets+=" $(hostname -I | awk '{print $1}')"
for ip in $targets; do
  code=$(client -m 5 "http://$ip:$QT_PORT/")
  [ "$code" = 000 ] || qt_fail "FINDING: the internal network reaches host port $QT_PORT at $ip (HTTP $code): internal: true is not sealed"
  qt_log "host port $QT_PORT at $ip: no answer from the internal network"
done

logs=$(docker logs "$PROXY" 2>&1)
grep -q '"host":"pypi.org","port":443,"allowed":true' <<<"$logs" || qt_fail "no allowed log line for pypi.org: $logs"
grep -q '"host":"files.pythonhosted.org","port":443,"allowed":false,"reason":"resolves to a private address 192.168.1.1"' <<<"$logs" ||
  qt_fail "no refusal log line for files.pythonhosted.org: $logs"
grep -q '"host":"example.com","port":443,"allowed":false,"reason":"host not on the allowlist"' <<<"$logs" ||
  qt_fail "no refusal log line for example.com: $logs"
qt_log "decision log: example.com refused, host not on the allowlist"
qt_log "proxy decision log present"

qt_log "PASS"
