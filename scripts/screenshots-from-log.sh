#!/usr/bin/env bash
# Usage: screenshots-from-log.sh <dev-space log file> <out dir>
# Writes every <name>-<width>.jpg the browser suite printed between SCREENSHOT-BEGIN and SCREENSHOT-END.
# The log adds "HH:MM:SS " and the test reporter adds indentation (or "# " in a TAP stream) to each line: stripped here.
# Other log lines (watchdog, test results) can sit between the base64 lines: only pure base64 lines are kept.
# A name that is not a plain *.jpg file name (a slash, "..", a leading dot) is skipped with a message on stderr, and so is
# a block that never reached its SCREENSHOT-END (a killed run): its partial .b64 is removed.
set -euo pipefail
[ $# -eq 2 ] && [ -f "$1" ] || { echo "usage: $0 <log-file> <out-dir>" >&2; exit 2; }
mkdir -p "$2"
awk -v out="$2" '
  function unfinished() {
    if (name != "") { close(file); system("rm -f -- \"" file "\""); print "unfinished screenshot block, dropped: " name > "/dev/stderr"; name = "" }
  }
  { sub(/\r$/, ""); sub(/^[0-9][0-9]:[0-9][0-9]:[0-9][0-9] /, ""); sub(/^[ \t]*(# )?[ \t]*/, "") }
  /^SCREENSHOT-BEGIN / {
    unfinished()
    if ($2 ~ /^[A-Za-z0-9][A-Za-z0-9._-]*\.jpg$/ && $2 !~ /\.\./) { name = $2; file = out "/" name ".b64"; printf "" > file }
    else print "bad screenshot name, block skipped: " $2 > "/dev/stderr"
    next
  }
  /^SCREENSHOT-END/    { if (name != "") { close(file); print name; name = "" } next }
  name != "" && /^[A-Za-z0-9+\/=]+$/ { print > file }
  END { unfinished() }
' "$1" | while read -r n; do
  case $n in */*|..*) continue ;; esac
  base64 -d "$2/$n.b64" > "$2/$n" && rm -f "$2/$n.b64"
done
echo "$(find "$2" -maxdepth 1 -name '*.jpg' | wc -l) screenshots in $2"
