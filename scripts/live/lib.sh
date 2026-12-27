# Shared helpers for the Docker-backed live checks (scripts/live/check-*.sh).
# Source it from a check; do not run it. Needs bash, curl, jq and a Docker daemon.
#
# Environment (all optional):
#   QT_IMAGE    image to test (default quietus:build-<branch>); only quietus:build-* and quietus:ci* are allowed,
#               so a check can never build over or run the image of a real install
#   QT_LAB_DIR  where fixture copies, data and backups go (default ~/quietus-live; point it at a roomy disk on
#               a server). Never under /tmp or another system folder: Quietus does not count those as a stack's data
#               (SHARED_HOST_PATHS in src/server/guard.ts), so check-protected would test nothing
#   QT_PORT     host port for the test Quietus (18100-18199, default picked from the branch name)
#   QT_REG_PORT host port for the throwaway fixture registry (18100-18199, default QT_PORT + 50 wrapped)
#   QT_INNER_PORT port the test Quietus listens on inside its container (default 8088)
#   QT_RUN_ARGS   bash array of extra `docker run` arguments for the test Quietus, set by a check before qt_start
#   QT_KEEP=1   leave the containers and the run folder in place for debugging. The test Quietus holds the
#               real Docker socket, so a kept folder's data/ holds its db with the host's container metadata.
#
# Safety: the test Quietus holds the real Docker socket, so it only ever sees a stacks folder made of
# copies of scripts/live/fixtures/. Fixture project names are fixed (qtest-upd ...), so two checks at once
# would share projects: every check takes one host-wide lock (/tmp/quietus-live.lock, whatever QT_LAB_DIR
# says) before it creates anything, and a second check fails fast instead. Cleanup removes only what this run made: its containers by exact
# name, containers, networks and volumes labelled quietus-test=1 whose compose project was started from
# this run's folder, and images this run pulled (never one that was already there).

set -euo pipefail

QT_LIVE_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
QT_REPO=$(cd "$QT_LIVE_DIR/../.." && pwd)
QT_FIXTURES="$QT_LIVE_DIR/fixtures"
QT_BRANCH=$(git -C "$QT_REPO" rev-parse --abbrev-ref HEAD 2>/dev/null | tr 'A-Z' 'a-z' | tr -c 'a-z0-9_.\n-' '-' || echo local)
QT_IMAGE=${QT_IMAGE:-quietus:build-$QT_BRANCH}
QT_LAB_DIR=${QT_LAB_DIR:-$HOME/quietus-live}
case "$(realpath -m "$QT_LAB_DIR")/" in
  /tmp/*|/etc/*|/usr/*|/lib/*|/proc/*|/sys/*|/dev/*|/run/*|/var/run/*|/var/lib/docker/*)
    echo "refusing QT_LAB_DIR=$QT_LAB_DIR: Quietus does not count data under /tmp or a system folder as a stack's own; use another folder" >&2
    exit 2 ;;
esac
QT_PORT=${QT_PORT:-$((18100 + $(printf '%s' "$QT_BRANCH" | cksum | cut -d' ' -f1) % 100))}
QT_NAME="qtest-quietus-$QT_BRANCH"
QT_SOCKET=${QT_SOCKET:-/var/run/docker.sock}
QT_CHECK=$(basename "$0" .sh)
QT_RUN_DIR=""
QT_COOKIES=""
QT_BASE="http://127.0.0.1:$QT_PORT"
QT_REG_PORT=${QT_REG_PORT:-$((18100 + (QT_PORT - 18100 + 50) % 100))}
QT_REG_NAME="qtest-registry-$QT_BRANCH"
# A fixture port to publish (@QT_APP_PORT@), so a check compares real port bindings.
QT_APP_PORT=${QT_APP_PORT:-$((18100 + (QT_PORT - 18100 + 25) % 100))}
QT_REGISTRY=""
QT_INNER_PORT=${QT_INNER_PORT:-8088}
QT_MINE=()    # containers this run started; cleanup removes only these by name
QT_PULLED=()  # images this run pulled (absent before); cleanup removes only these

# qt_image_ok TAG: only throwaway build tags; never quietus:dev, quietus:latest or any other real install's image.
qt_image_ok() {
  case "$1" in
    quietus:build-*|quietus:ci*) return 0 ;;
    *) return 1 ;;
  esac
}
if ! qt_image_ok "$QT_IMAGE"; then
  echo "refusing image $QT_IMAGE: only quietus:build-* or quietus:ci* may be built or run by live checks" >&2
  exit 2
fi
for _p in "$QT_PORT" "$QT_REG_PORT" "$QT_APP_PORT"; do
  if ! [[ "$_p" =~ ^[0-9]+$ ]] || [ "$_p" -lt 18100 ] || [ "$_p" -gt 18199 ] || [ "$QT_PORT" = "$QT_REG_PORT" ] ||
    [ "$QT_APP_PORT" = "$QT_PORT" ] || [ "$QT_APP_PORT" = "$QT_REG_PORT" ]; then
    echo "refusing ports QT_PORT=$QT_PORT QT_REG_PORT=$QT_REG_PORT QT_APP_PORT=$QT_APP_PORT: all must be 18100-18199 and differ" >&2
    exit 2
  fi
done

qt_log() { printf '[%s %s] %s\n' "$(date +%H:%M:%S)" "$QT_CHECK" "$*"; }
qt_fail() {
  printf '[%s %s] FAIL: %s\n' "$(date +%H:%M:%S)" "$QT_CHECK" "$*" >&2
  exit 1
}

# qt_build: build the image under test from this worktree.
# qt_build runs in a subshell with an EXIT trap, so a failed or interrupted build still removes its builder stage.
# Accepted cost (2026-12-10): removing the stage drops its layer cache, so every build reinstalls the dependencies.
qt_build() (
  qt_log "building $QT_IMAGE"
  QT_BUILD_ID=$(cat /proc/sys/kernel/random/uuid)
  trap qt_rm_builder_stage EXIT
  # quietus.head: the commit the image was built from, so a check can refuse an image older than the code beside it.
  docker build -q -t "$QT_IMAGE" --build-arg "QUIETUS_BUILD_ID=$QT_BUILD_ID" --label "quietus.head=$(git -C "$QT_REPO" rev-parse HEAD)" "$QT_REPO" >/dev/null
)

# qt_rm_builder_stage: remove this run's own dangling builder stage (Dockerfile labels it quietus.build=<id>).
# Filtered on dangling=true and this build's id, never `docker image prune` or an unfiltered dangling delete: other
# projects' images and other builders' parallel builds are on this host. dangling=true never matches a tagged image.
QT_BUILD_ID=""
qt_rm_builder_stage() {
  [ -n "$QT_BUILD_ID" ] || return 0
  docker images -q -f dangling=true -f label=quietus.stage=builder -f "label=quietus.build=$QT_BUILD_ID" | xargs -r docker rmi >/dev/null 2>&1 || true
}

# qt_pull REF: pull with retries (Docker Hub times out now and then). Exit 77 (skip) when it never works.
# An official image (no slash, or library/x) falls back to its public.ecr.aws/docker/library mirror, tagged as the plain
# name. Official images are kept after the run (not in QT_PULLED): removing them made every run re-pull until Docker
# Hub's anonymous limit hit. Disk cost: about 1.1 GB once (mysql:8 ~0.8 GB, postgres:16-alpine ~0.3 GB, the rest small).
# QT_PULL_HUB=0 skips Docker Hub (to prove the fallback). Any other image is still removed by qt_cleanup.
qt_pull() {
  local i official='' mirror
  docker image inspect "$1" >/dev/null 2>&1 && return 0
  case "$1" in */*) [ "${1#library/}" != "$1" ] && official=1 ;; *) official=1 ;; esac
  if [ "${QT_PULL_HUB:-1}" != 0 ]; then
    for i in 1 2 3 4 5; do
      if docker pull -q "$1" >/dev/null 2>&1; then
        [ -n "$official" ] || QT_PULLED+=("$1")
        return 0
      fi
      sleep 5
    done
  fi
  if [ -n "$official" ]; then
    mirror="public.ecr.aws/docker/library/${1#library/}"
    if docker pull -q "$mirror" >/dev/null 2>&1 && docker tag "$mirror" "$1" && docker rmi "$mirror" >/dev/null; then
      qt_log "pulled $1 from $mirror (Docker Hub failed or skipped), tagged $1, kept for the next run"
      return 0
    fi
  fi
  echo "skip: cannot pull $1 (registry unreachable?)" >&2
  exit 77
}

# qt_lock: one live check at a time on this host (fixture project names are fixed). Taken before anything is
# created. Fixed path, not under QT_LAB_DIR or TMPDIR, so two runs with different settings still share it.
# To queue behind other runs, wrap a check, setting QT_LOCKED=1 and a hard limit so a hang cannot hold the lock:
#   flock -w 1800 /tmp/quietus-live.lock timeout -k 30 600 env QT_LOCKED=1 bash scripts/live/check-x.sh
# Never a shell loop that retries `flock ... true`: it only waits, then runs the check without holding the lock.
# QT_LOCKED=1 set by hand without that flock skips the lock entirely: the check then runs unguarded.
qt_lock() {
  [ -n "${QT_LOCKED:-}" ] && return 0
  exec 9>/tmp/quietus-live.lock
  flock -n 9 || qt_fail "another live check is running (lock /tmp/quietus-live.lock)"
  QT_LOCKED=1
}

# qt_registry REF...: start a throwaway registry on 127.0.0.1:$QT_REG_PORT holding the given images, so the
# updates Quietus runs pull locally instead of from Docker Hub. Fixtures name images as @QT_REGISTRY@/<ref>.
# Each image is pulled back after its push: with Docker's containerd image store the local image is the multi-platform
# index and the push sends only this platform, under another digest. After the pull the local id is the one the registry
# serves, as on a host that pulled the image; with the older image store the pull changes nothing.
qt_registry() {
  qt_lock
  trap qt_cleanup EXIT
  qt_pull registry:2
  docker container inspect "$QT_REG_NAME" >/dev/null 2>&1 && qt_fail "$QT_REG_NAME already exists (another check running, or a leftover)"
  QT_MINE+=("$QT_REG_NAME")
  docker run -d --name "$QT_REG_NAME" --label quietus-test=1 --memory 256m --cpus 1 \
    -p "127.0.0.1:$QT_REG_PORT:5000" registry:2 >/dev/null
  QT_REGISTRY="127.0.0.1:$QT_REG_PORT"
  local ref i
  for ref in "$@"; do
    qt_pull "$ref"
    docker tag "$ref" "$QT_REGISTRY/$ref"
    for i in $(seq 1 10); do
      docker push -q "$QT_REGISTRY/$ref" >/dev/null 2>&1 && break
      [ "$i" = 10 ] && qt_fail "could not push $ref to the fixture registry"
      sleep 1
    done
    docker pull -q "$QT_REGISTRY/$ref" >/dev/null || qt_fail "could not pull $ref back from the fixture registry"
  done
}

# qt_start FIXTURE...: copy the named fixture stacks into a fresh run folder and start a capped test
# Quietus that sees only them, mounted at the same path inside and outside (the D1 layout).
qt_start() {
  qt_lock
  docker image inspect "$QT_IMAGE" >/dev/null 2>&1 || qt_fail "image $QT_IMAGE not found (run qt_build or set QT_IMAGE)"
  # C01-ui P3-9: the log says which code and which image it checked, first thing.
  qt_log "head $(git -C "$QT_REPO" rev-parse HEAD 2>/dev/null || echo unknown) image $QT_IMAGE $(docker image inspect -f '{{.Id}}' "$QT_IMAGE")"
  if docker container inspect "$QT_NAME" >/dev/null 2>&1; then
    qt_fail "$QT_NAME already exists (another check running, or a leftover: docker rm -f $QT_NAME)"
  fi
  QT_RUN_DIR="$QT_LAB_DIR/$QT_BRANCH/$QT_CHECK-$(date +%Y%m%d%H%M%S)"
  mkdir -p "$QT_RUN_DIR/data" "$QT_RUN_DIR/backups" "$QT_RUN_DIR/stacks"
  chmod 700 "$QT_RUN_DIR"  # data/ gets the host's container metadata (the test Quietus holds the real socket)
  # QT_STACKS_VIA=<name> (opt-in, check-protected.sh): the test Quietus mounts its stacks folder at the same path
  # through the host link <run>/<name> -> <run>, so a folder above its same-path mount is a link it cannot see.
  # QT_STACKS_HOST is that path; without the variable it is <run>/stacks, as before.
  QT_STACKS_HOST="$QT_RUN_DIR/stacks"
  if [ -n "${QT_STACKS_VIA:-}" ]; then
    ln -s "$QT_RUN_DIR" "$QT_RUN_DIR/$QT_STACKS_VIA"
    QT_STACKS_HOST="$QT_RUN_DIR/$QT_STACKS_VIA/stacks"
  fi
  # Its own instance id, so its boot sweep (sandbox.ts removeSandboxObjects by quietus.sandbox.owner) can never
  # match a sandbox of another Quietus on this host. A data folder copied from another Quietus must not keep its id.
  QT_INSTANCE_ID=$(cat /proc/sys/kernel/random/uuid)
  if docker ps -a --filter label=quietus.sandbox.owner --format '{{.Label "quietus.sandbox.owner"}}' | grep -qx "$QT_INSTANCE_ID" ||
    docker network ls --filter label=quietus.sandbox.owner --format '{{.Label "quietus.sandbox.owner"}}' | grep -qx "$QT_INSTANCE_ID"; then
    qt_fail "the test Quietus's instance id is already an owner label on this host"
  fi
  echo "$QT_INSTANCE_ID" >"$QT_RUN_DIR/data/instance-id"
  QT_COOKIES="$QT_RUN_DIR/cookies.txt"
  trap qt_cleanup EXIT
  local f
  for f in "$@"; do
    [ -d "$QT_FIXTURES/$f" ] || qt_fail "no fixture $f"
    cp -r "$QT_FIXTURES/$f" "$QT_RUN_DIR/stacks/"
    [ -z "$QT_REGISTRY" ] || find "$QT_RUN_DIR/stacks/$f" -name '*.y*ml' -exec sed -i "s|@QT_REGISTRY@|$QT_REGISTRY|g" {} +
    find "$QT_RUN_DIR/stacks/$f" -name '*.y*ml' -exec sed -i "s|@QT_APP_PORT@|$QT_APP_PORT|g" {} +
    # @QT_RUN_DIR@: a host path outside every folder the test Quietus mounts (data the real install cannot see).
    find "$QT_RUN_DIR/stacks/$f" -name '*.y*ml' -exec sed -i "s|@QT_RUN_DIR@|$QT_RUN_DIR|g" {} +
  done
  QT_MINE+=("$QT_NAME")
  # Run as the calling user (plus the socket's group) so every file it writes can be removed afterwards.
  docker run -d --name "$QT_NAME" --label quietus-test=1 --memory 2g --cpus 2 \
    --user "$(id -u):$(stat -c %g "$QT_SOCKET")" -e HOME=/data \
    -p "127.0.0.1:$QT_PORT:$QT_INNER_PORT" \
    -v "$QT_RUN_DIR/data:/data" \
    -v "$QT_RUN_DIR/backups:$QT_RUN_DIR/backups" -e QUIETUS_BACKUPS_DIR="$QT_RUN_DIR/backups" \
    -v "$QT_STACKS_HOST:$QT_STACKS_HOST" -e QUIETUS_STACKS_DIR="$QT_STACKS_HOST" \
    -v "$QT_SOCKET:/var/run/docker.sock" \
    -e QUIETUS_PUBLIC_URL="$QT_BASE" \
    "${QT_RUN_ARGS[@]+"${QT_RUN_ARGS[@]}"}" \
    "$QT_IMAGE" >/dev/null
  local i
  for i in $(seq 1 60); do
    if curl -fsS "$QT_BASE/api/health" >/dev/null 2>&1; then
      qt_log "test Quietus up on $QT_BASE (run folder $QT_RUN_DIR)"
      return 0
    fi
    sleep 1
  done
  docker logs --tail 40 "$QT_NAME" >&2 || true
  qt_fail "test Quietus did not answer /api/health in 60 s"
}

# qt_admin: create the first admin through /api/auth/setup; the session cookie lands in $QT_COOKIES.
qt_admin() {
  local code pw  # a fresh password per run: the test Quietus holds the real Docker socket
  pw="qtest-$(od -An -tx1 -N16 /dev/urandom | tr -d ' \n')"
  code=$(curl -sS -o /dev/null -w '%{http_code}' -c "$QT_COOKIES" -H 'Content-Type: application/json' \
    --data-binary @- "$QT_BASE/api/auth/setup" <<<"{\"username\":\"qtest-admin\",\"password\":\"$pw\"}")  # stdin: not in ps
  [ "$code" = 200 ] || qt_fail "admin setup returned HTTP $code"
  # U02: a new install starts watch-only, and these checks are about what Quietus does when it may act.
  qt_api PATCH /settings '{"watchOnly":false}'
  [ "$QT_STATUS" = 200 ] || qt_fail "turning watch-only off returned HTTP $QT_STATUS: $QT_BODY"
}

# qt_registry_digest NAME TAG: the digest the fixture registry holds for that tag. Never read it from the local
# RepoDigests: with Docker's containerd image store those name the whole multi-platform index, while a push sends only
# the platform that is here, under another digest.
qt_registry_digest() {
  curl -fsS -o /dev/null -D - -I -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json' \
    "http://$QT_REGISTRY/v2/$1/manifests/$2" | tr -d '\r' | awk 'tolower($1) == "docker-content-digest:" { print $2 }'
}

# qt_api METHOD PATH [JSON]: call the API with the session cookie. Sets QT_STATUS (HTTP code) and QT_BODY.
# Call it directly, not inside $(...): a subshell would lose both variables.
QT_STATUS=""
QT_BODY=""
qt_api() {
  local method=$1 path=$2 body=${3:-} out="$QT_RUN_DIR/last-response"
  local args=(-sS -o "$out" -w '%{http_code}' -b "$QT_COOKIES" -X "$method")
  # The body goes to curl on stdin, never on its command line (a secret in it would show in ps).
  [ -n "$body" ] && args+=(-H 'Content-Type: application/json' --data-binary @-)
  [ -z "${QT_API_MAX:-}" ] || args+=(-m "$QT_API_MAX")  # QT_API_MAX=SECONDS qt_api ...: a bound on one call
  QT_STATUS=$(curl "${args[@]}" "$QT_BASE/api$path" <<<"$body") || QT_STATUS=000
  QT_BODY=$(cat "$out" 2>/dev/null || true)
}

# qt_container PROJECT SERVICE: id of the one container compose made for that service ("" if none).
qt_container() {
  docker ps -aq --no-trunc --filter "label=com.docker.compose.project=$1" --filter "label=com.docker.compose.service=$2"
}

# qt_wait_health ID STATUS [SECONDS]: wait until docker reports that health status.
qt_wait_health() {
  local id=$1 want=$2 secs=${3:-30} i st=""
  for i in $(seq 1 "$secs"); do
    st=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$id" 2>/dev/null || true)
    [ "$st" = "$want" ] && return 0
    sleep 1
  done
  qt_fail "container ${id:0:12} health is '$st', wanted '$want' after ${secs}s"
}

# Projects started from this run's folder (the fixtures plus anything a broken build named differently).
# A project whose name lacks the qtest- prefix is left behind on purpose: leaking is the safe direction.
qt_run_projects() {
  [ -n "$QT_RUN_DIR" ] || return 0
  {
    ls "$QT_RUN_DIR/stacks" 2>/dev/null || true
    docker ps -a --filter label=quietus-test=1 \
      --format '{{.Label "com.docker.compose.project"}} {{.Label "com.docker.compose.project.working_dir"}}' |
      awk -v d="$QT_RUN_DIR/" 'index($2, d) == 1 { print $1 }'
  } | grep -E '^qtest-' | sort -u
}

qt_cleanup() {
  local rc=$?
  set +e
  if [ -n "${QT_KEEP:-}" ]; then
    qt_log "QT_KEEP set: leaving $QT_NAME and $QT_RUN_DIR"
    return $rc
  fi
  qt_rm_builder_stage  # a build that failed late still leaves its stage
  [ ${#QT_MINE[@]} -eq 0 ] || docker rm -f "${QT_MINE[@]}" >/dev/null 2>&1
  # Digest references first, then tags: an image pulled by digest only lists as repo:<none>, which rmi refuses.
  if [ -n "$QT_REGISTRY" ]; then
    docker image ls --digests --format '{{if ne .Digest "<none>"}}{{.Repository}}@{{.Digest}}{{end}}' | grep -F "$QT_REGISTRY/" | sort -u | xargs -r docker rmi >/dev/null
    docker image ls --format '{{if ne .Tag "<none>"}}{{.Repository}}:{{.Tag}}{{end}}' | grep -F "$QT_REGISTRY/" | xargs -r docker rmi >/dev/null
  fi
  local p ids
  for p in $(qt_run_projects); do
    ids=$(docker ps -aq --filter "label=com.docker.compose.project=$p" --filter label=quietus-test=1)
    [ -n "$ids" ] && docker rm -f $ids >/dev/null
    docker network ls -q --filter "label=com.docker.compose.project=$p" --filter label=quietus-test=1 | xargs -r docker network rm >/dev/null
    docker volume ls -q --filter "label=com.docker.compose.project=$p" --filter label=quietus-test=1 | xargs -r docker volume rm >/dev/null
  done
  # Pulled images last: the containers using them are gone by now. A plain rmi refuses an image still in use.
  [ ${#QT_PULLED[@]} -eq 0 ] || docker rmi "${QT_PULLED[@]}" >/dev/null 2>&1 || qt_log "could not remove pulled images: ${QT_PULLED[*]}"
  # The registry's images a pull left dangling (the tag moved on, the old image kept its repo name). Plain rmi, never -f.
  if [ -n "$QT_REGISTRY" ]; then
    local img
    for img in $(docker image ls -q --filter "reference=$QT_REGISTRY/*" --filter "reference=$QT_REGISTRY/*/*" | sort -u); do
      docker rmi "$img" >/dev/null 2>&1 || qt_log "could not remove registry image $img"
    done
  fi
  case "$QT_RUN_DIR" in
    "$QT_LAB_DIR"/*/*) find "$QT_RUN_DIR" -delete 2>/dev/null || qt_log "could not fully remove $QT_RUN_DIR" ;;
  esac
  return $rc
}
