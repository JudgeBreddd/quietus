#!/bin/sh
# v1 runs whatever the env says. v2 needs NEW_FLAG=1 and fails while /data/fail-live exists (a marker the forced-fail
# check drops on live only, after the rehearsal copy was taken). NEW_FLAG comes from /conf/app.env (a bind mount of the
# stack's conf/ folder: a copied mount, so a recipe can edit it on the copy and on live). A NEW_FLAG set in the container
# env (a set-env step, or the compose .env once the compose file passes it on) wins over the file.
[ -z "${NEW_FLAG+x}" ] && [ -f /conf/app.env ] && . /conf/app.env
echo "needsenv v$QT_V starting (NEW_FLAG=${NEW_FLAG:-unset})"
if [ "$QT_V" = 2 ]; then
  # check-restore-files.sh (R33) drops /data/rewrite-conf on live: v2 then rewrites its own config, adds a file, and fails.
  [ -f /data/rewrite-conf ] && { echo REWRITTEN_BY_V2=1 > /conf/app.env; echo v2 > /conf/written-by-v2; echo "needsenv v2 rewrote /conf/app.env and failed"; exit 1; }
  [ "${NEW_FLAG:-0}" = 1 ] || { echo "needsenv v2 refuses to start: NEW_FLAG must be 1"; exit 1; }
  [ -f /data/fail-live ] && { echo "needsenv v2 forced failure: /data/fail-live is present"; exit 1; }
fi
[ -f /data/seed ] || echo seeded > /data/seed
echo "needsenv v$QT_V ready"
exec sleep 86400
