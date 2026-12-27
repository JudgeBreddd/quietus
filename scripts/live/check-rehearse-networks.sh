#!/usr/bin/env bash
# Live check (C01 branch 4, coordinator F): 12 rehearsal networks can exist at once, each on its own /27 from the
# rehearsal pool, and the sweep removes them all. On a host whose Docker default address pools are nearly used up
# (a network made without --subnet fails with "all predefined address pools have been fully subnetted"), this is
# the proof that rehearsals never need those pools.
# 1. Twelve times: read every network's subnets, let subnets.ts (from the image under test) pick a free /27, create
#    an internal network qreh-qtestnetNN-net labelled like a rehearsal's. Same order as the runner: list, then allocate.
# 2. All 12 exist at once, every subnet is inside 10.213.0.0/16 and none repeats.
# 3. sweep.ts (from the image, one call per rehearsal id) removes them; none is left.
source "$(dirname "$0")/lib.sh"

POOL=10.213.0.0/16
IDS=()
ALLOC_JS='import("/app/dist/server/rehearsal/subnets.js").then((m) => {
  const inspect = JSON.parse(require("fs").readFileSync(0, "utf8"));
  console.log(m.allocateSubnets(process.argv[1], m.subnetsInUse(inspect), 1)[0]);
});'
SWEEP_JS='Promise.all([import("/app/dist/server/rehearsal/sweep.js"), import("/app/dist/server/rehearsal/helper.js")]).then(async ([s, h]) => {
  for (const id of process.argv.slice(1)) {
    const r = await s.sweep({ run: h.dockerCli, image: "", owner: "qtest-owner", rehearsalDir: "", id });
    console.log(id, "networks", r.networks.length, "errors", r.errors.length);
  }
});'

net_cleanup() {
  local rc=$? id
  set +e
  for id in "${IDS[@]}"; do docker network rm "qreh-$id-net" >/dev/null 2>&1; done
  (exit $rc)
  qt_cleanup
}

qt_lock
trap net_cleanup EXIT
docker image inspect "$QT_IMAGE" >/dev/null 2>&1 || qt_build

for i in $(seq -w 1 12); do
  id="qtestnet$i"
  docker network inspect "qreh-$id-net" >/dev/null 2>&1 && qt_fail "qreh-$id-net is left from an earlier run"
  subnet=$(docker network inspect $(docker network ls -q) |
    docker run -i --rm --label quietus-test=1 --network none --entrypoint node "$QT_IMAGE" -e "$ALLOC_JS" "$POOL")
  IDS+=("$id")
  docker network create --internal --subnet "$subnet" --label "quietus.rehearsal=$id" --label quietus.rehearsal.owner=qtest-owner --label quietus-test=1 "qreh-$id-net" >/dev/null ||
    qt_fail "could not create network $i on $subnet"
done

subnets=$(for id in "${IDS[@]}"; do docker network inspect -f '{{range .IPAM.Config}}{{.Subnet}}{{end}}' "qreh-$id-net"; done)
qt_log "12 networks at once: $(tr '\n' ' ' <<<"$subnets")"
[ "$(wc -l <<<"$subnets")" = 12 ] || qt_fail "expected 12 networks"
[ "$(sort -u <<<"$subnets" | wc -l)" = 12 ] || qt_fail "a subnet repeats"
grep -v '^10\.213\.[0-9]*\.[0-9]*/27$' <<<"$subnets" && qt_fail "a subnet is outside $POOL or not a /27"

out=$(docker run --rm --label quietus-test=1 --network none --user "$(id -u):$(stat -c %g "$QT_SOCKET")" \
  -v "$QT_SOCKET:/var/run/docker.sock" -e HOME=/tmp --entrypoint node "$QT_IMAGE" -e "$SWEEP_JS" "${IDS[@]}")
qt_log "sweep: $(tr '\n' ';' <<<"$out")"
left=$(docker network ls -q --filter label=quietus.rehearsal | xargs -r docker network inspect -f '{{.Name}}' | grep -E '^qreh-qtestnet' || true)
[ -z "$left" ] || qt_fail "networks left after the sweep: $left"
qt_log "PASS"
