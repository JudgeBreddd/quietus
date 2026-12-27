#!/usr/bin/env bash
# Live check (C01 branch 3): a rehearsal overlay volume over a lower folder that a "live app" keeps writing to
# (spec-phase-13 § a3, and the § h weakest part). Everything is this check's own: the lab folder, the writer
# process, the volume and the containers. No real stack's data is touched.
#
# 1. The volume is made with the exact arguments helper.ts overlayVolumeArgs builds (printed by the image under
#    test), so the code path is the one proven. The daemon mounts it: no privileged container.
# 2. While a host writer appends numbered lines to lower/live/log, a sealed copy container reads that file
#    through the overlay for a few seconds and counts torn lines (any malformed line but the last), then
#    changes, deletes and adds files and appends to the live log from the copy side. first/last in its
#    output show the copy sees the live app's new lines until it writes the file itself (then copy-up freezes
#    its view): an overlay is not a snapshot.
# 3. After: the lower static files' checksum is unchanged, the lower log holds no line from the copy, every
#    lower log line is well formed, the copy's changes are in the upper dir (a whiteout for the delete).
# 4. Once the volume is removed: no mount in /proc/mounts names the lab folder; then the upper and work dirs
#    (root-owned, removed by this check's own labelled container) are gone.
# Cleanup runs on success, failure, SIGINT and SIGTERM, and also first, so a run after a killed run starts clean.
#
# QT_OVERLAY_ROOT: where the lab folder goes (default QT_LAB_DIR). Upper and work must be on one disk filesystem.
source "$(dirname "$0")/lib.sh"

BUSYBOX_IMAGE=busybox@sha256:73aaf090f3d85aa34ee199857f03fa3a95c8ede2ffd4cc2cdb5b94e566b11662
ROOT=${QT_OVERLAY_ROOT:-$QT_LAB_DIR}
LAB="$ROOT/qtest-overlay-$QT_BRANCH"
VOL="qtest-ovl-$QT_BRANCH"
COPY="qtest-ovl-copy-$QT_BRANCH"
WIPER="qtest-ovl-wipe-$QT_BRANCH"
PIDFILE="$ROOT/qtest-overlay-$QT_BRANCH.writer.pid"

case "$LAB" in
  /*/qtest-overlay-*) ;;
  *) qt_fail "lab folder $LAB is not an absolute qtest-overlay-* path" ;;
esac

# wipe_lab: empty the lab folder through our own container (upper and work hold root-owned files), then remove it.
wipe_lab() {
  [ -d "$LAB" ] || return 0
  docker rm -f "$WIPER" >/dev/null 2>&1 || true
  docker run --rm --name "$WIPER" --label quietus-test=1 --network none \
    --mount "type=bind,source=$LAB,target=/lab" "$BUSYBOX_IMAGE" find /lab -mindepth 1 -delete
  rmdir "$LAB"
}

# ovl_clean: everything this check can leave, by exact name; safe to run twice and before the first step.
ovl_clean() {
  local f
  for f in "$PIDFILE" "$PIDFILE.sock"; do
    [ -f "$f" ] || continue
    kill "$(cat "$f")" 2>/dev/null || true
    rm -f "$f"
  done
  docker rm -f "$COPY" >/dev/null 2>&1 || true
  docker volume rm "$VOL" >/dev/null 2>&1 || true
  wipe_lab >/dev/null 2>&1 || qt_log "could not fully remove $LAB"
}

ovl_cleanup() {
  local rc=$?
  set +e
  trap - INT TERM
  [ -n "${QT_KEEP:-}" ] || ovl_clean
  (exit $rc)
  qt_cleanup
}

# overlayVolumeArgs from the image under test, one argument per line.
ARGS_JS='import("/app/dist/server/rehearsal/helper.js").then((m) => {
  const e = process.env;
  const step = { kind: "overlay", volume: e.OVL_VOL, lower: e.OVL_LOWER, upper: e.OVL_UP, work: e.OVL_WORK };
  for (const a of m.overlayVolumeArgs("qtest", step)) console.log(a);
});'

# torn_lines FILE: malformed lines, the last line excepted (an append can be caught half written by any reader).
torn_lines() {
  awk 'NR > 1 && prev !~ /^line [0-9]+ x+$/ { bad++ } { prev = $0 } END { print bad + 0 }' "$1"
}

qt_lock
trap ovl_cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir -p "$ROOT"
# Start clean: a killed earlier run may have left the writer, the copy, the volume or the lab folder.
qt_pull "$BUSYBOX_IMAGE"
ovl_clean
[ -e "$LAB" ] && qt_fail "$LAB is left from an earlier run and could not be removed"
docker volume inspect "$VOL" >/dev/null 2>&1 && qt_fail "volume $VOL is left from an earlier run"

qt_build
qt_log "head $(git -C "$QT_REPO" rev-parse HEAD) image $QT_IMAGE $(docker image inspect -f '{{.Id}}' "$QT_IMAGE")"

mkdir -p "$LAB/lower/static/sub" "$LAB/lower/live" "$LAB/up" "$LAB/work"
for f in a b c sub/d; do head -c 65536 /dev/urandom >"$LAB/lower/static/$f"; done
sum_static() { (cd "$LAB/lower/static" && find . -type f | sort | xargs sha256sum | sha256sum | cut -d' ' -f1); }
before=$(sum_static)

# The "live app": appends numbered lines until stopped, the lab folder goes, or 100000 lines.
LIVE_LOG="$LAB/lower/live/log"
X=$(printf 'x%.0s' $(seq 200))
(
  i=0
  while [ -d "$LAB/lower/live" ] && [ "$i" -lt 100000 ]; do
    i=$((i + 1))
    echo "line $i $X" >>"$LIVE_LOG" || break
    sleep 0.005
  done
) &
echo $! >"$PIDFILE"
# The "live app"'s unix socket in the lower dir: a listener that logs every connection it accepts.
SOCK_PY='import os, socket, sys
p, log = sys.argv[1], sys.argv[2]
# Bound by its short name from its own folder: a long QT_LAB_DIR path overflows sun_path ("AF_UNIX path too long").
os.chdir(os.path.dirname(p)); name = os.path.basename(p)
s = socket.socket(socket.AF_UNIX); s.bind(name); os.chmod(name, 0o666); s.listen(4)
while True:
    c, _ = s.accept(); open(log, "a").write("accepted\n"); c.close()'
python3 -c "$SOCK_PY" "$LAB/lower/live/app.sock" "$LAB/accepts" &
echo $! >"$PIDFILE.sock"
sleep 1
[ -S "$LAB/lower/live/app.sock" ] || qt_fail "the live app's socket was not created"

# 1. The volume, with helper.ts's own arguments.
mapfile -t ARGS < <(docker run --rm --network none --label quietus-test=1 --entrypoint node \
  -e "OVL_LOWER=$LAB/lower" -e "OVL_UP=$LAB/up" -e "OVL_WORK=$LAB/work" -e "OVL_VOL=$VOL" \
  "$QT_IMAGE" -e "$ARGS_JS")
[ "${ARGS[0]:-}" = volume ] || qt_fail "overlayVolumeArgs printed nothing usable: ${ARGS[*]:-}"
# The label helper.ts sets is quietus.rehearsal=<id>; this check's objects also carry quietus-test=1.
docker "${ARGS[@]::${#ARGS[@]}-1}" --label quietus-test=1 "${ARGS[-1]}" >/dev/null
qt_log "overlay volume $VOL made with overlayVolumeArgs: ${ARGS[*]}"

# 1b. The live app's socket seen through the overlay: connect() is refused (the overlay's socket inode is not the
# bound one), while the same socket through a plain bind (the control) connects. The listener counts accepts.
PROBE_JS='const net = require("net");
const one = (p) => new Promise((r) => net.connect(p).on("connect", function () { this.end(); r(p + "=connected"); }).on("error", (e) => r(p + "=" + e.code)));
Promise.all(process.argv.slice(1).map(one)).then((x) => console.log(x.join(" ")));'
probe=$(docker run --rm --label quietus-test=1 --network none --user "$(id -u)" --entrypoint node \
  --mount "type=volume,source=$VOL,target=/data" --mount "type=bind,source=$LAB/lower/live,target=/direct" \
  "$QT_IMAGE" -e "$PROBE_JS" /data/live/app.sock /direct/app.sock)
qt_log "socket probe: $probe; listener accepted $(grep -c accepted "$LAB/accepts" 2>/dev/null || echo 0)"
[ "$probe" = "/data/live/app.sock=ECONNREFUSED /direct/app.sock=connected" ] || qt_fail "FINDING: socket through the overlay: $probe"
[ "$(grep -c accepted "$LAB/accepts")" = 1 ] || qt_fail "the listener accepted $(grep -c accepted "$LAB/accepts") connections, expected 1 (the control)"
kill "$(cat "$PIDFILE.sock")" 2>/dev/null || true
rm -f "$PIDFILE.sock" "$LAB/lower/live/app.sock"

# 2. The copy: reads the live log through the overlay, then writes on its side.
docker run -d --name "$COPY" --label quietus-test=1 --network none --memory 64m --cpus 0.5 \
  --mount "type=volume,source=$VOL,target=/data" "$BUSYBOX_IMAGE" sh -c '
    cd /data
    first=$(wc -l < live/log); torn=0; reads=0
    end=$(( $(date +%s) + 6 ))
    while [ "$(date +%s)" -lt "$end" ]; do
      t=$(awk "NR > 1 && prev !~ /^line [0-9]+ x+\$/ { bad++ } { prev = \$0 } END { print bad + 0 }" live/log)
      torn=$((torn + t)); reads=$((reads + 1))
    done
    last=$(wc -l < live/log)
    echo changed > static/a; rm static/b; echo new > static/new; echo "COPY wrote this" >> live/log
    echo "reads=$reads torn=$torn first=$first last=$last"' >/dev/null
sleep 2
mounted=$(grep -c -F "$LAB" /proc/mounts || true)
[ "$mounted" -ge 1 ] || qt_fail "no mount names $LAB while the copy runs: /proc/mounts cannot see the daemon's mounts, so step 4 would prove nothing"
qt_log "while the copy runs: $mounted mount(s) name the lab folder"
[ "$(docker wait "$COPY")" = 0 ] || qt_fail "copy container failed: $(docker logs "$COPY" 2>&1 | tail -5)"
result=$(docker logs "$COPY" 2>&1 | tail -1)
qt_log "copy read the live log through the overlay: $result"
case "$result" in
  *" torn=0 "*) ;;
  *) qt_fail "FINDING: the copy read torn lines from a lower file being written: $result" ;;
esac
docker rm -f "$COPY" >/dev/null

# 3. The lower layer was never written by the copy.
[ "$(sum_static)" = "$before" ] || qt_fail "lower static files changed under the overlay"
grep -q COPY "$LIVE_LOG" && qt_fail "the copy's append reached the lower live log"
[ "$(torn_lines "$LIVE_LOG")" = 0 ] || qt_fail "the lower live log has malformed lines"
[ -c "$LAB/up/static/b" ] || qt_fail "no whiteout for the deleted file in the upper dir"
[ "$(cat "$LAB/up/static/a")" = changed ] || qt_fail "the copy's change is not in the upper dir"
[ -f "$LAB/up/static/new" ] || qt_fail "the copy's new file is not in the upper dir"
qt_log "lower unchanged (static checksum $before), the copy's writes are all in the upper dir"

# 4. Nothing stays mounted; upper and work go.
kill "$(cat "$PIDFILE")" 2>/dev/null || true
rm -f "$PIDFILE"
docker volume rm "$VOL" >/dev/null
left=$(grep -c -F "$LAB" /proc/mounts || true)
[ "$left" = 0 ] || qt_fail "$left mount(s) still name $LAB after the volume was removed"
qt_log "after removing the volume: 0 mounts name the lab folder"
docker run --rm --name "$WIPER" --label quietus-test=1 --network none \
  --mount "type=bind,source=$LAB,target=/lab" "$BUSYBOX_IMAGE" find /lab/up /lab/work -mindepth 1 -delete
rmdir "$LAB/up" "$LAB/work"
[ ! -e "$LAB/up" ] && [ ! -e "$LAB/work" ] || qt_fail "upper or work dir still there"
qt_log "upper and work dirs removed"

qt_log "PASS"
