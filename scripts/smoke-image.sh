#!/usr/bin/env bash
# Start a built Quietus image with nothing mounted and wait for /api/health; print its log and fail when it never answers.
#   scripts/smoke-image.sh IMAGE
set -euo pipefail
image=${1:?usage: smoke-image.sh IMAGE}
id=$(docker run -d "$image")
trap 'docker rm -f -v "$id" >/dev/null' EXIT
for _ in $(seq 1 30); do
  if docker exec "$id" curl -fsS http://127.0.0.1:8088/api/health; then echo; echo "$image: healthy"; exit 0; fi
  [ "$(docker inspect -f '{{.State.Running}}' "$id")" = true ] || break
  sleep 1
done
echo "$image never answered /api/health:" >&2
docker logs "$id" >&2
exit 1
