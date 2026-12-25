#!/bin/bash
# Update (or roll back) a containerized Maison worker from its host: check out REF in the checkout the container
# mounts, restart the container (its entry point builds the new version and runs it), and wait until the worker
# reports REF to its coordinator.
#
#   scripts/container-update.sh REF DIR NAME
#     DIR   the host folder the container mounts: DIR/maison (the checkout) and DIR/home (the worker's data)
#     NAME  the container's name
#   MAISON_CONTAINER_ENGINE  podman (default) or docker; its own settings (e.g. XDG_CONFIG_HOME) come from the caller
set -euo pipefail
say() { printf '%s %s\n' "$(date '+%H:%M:%S')" "$*"; }
die() { say "ERROR: $*" >&2; exit 1; }
[ $# -eq 3 ] || die "usage: scripts/container-update.sh REF DIR NAME"
REF="$1" DIR="$2" NAME="$3"
ENGINE="${MAISON_CONTAINER_ENGINE:-podman}"
REPO="$DIR/maison"
CFG="$DIR/home/config/worker.json"
[ -d "$REPO/.git" ] || die "$REPO is not a Maison checkout"
[ -f "$CFG" ] || die "$CFG is missing: enrol the worker first (docs/containers.md)"
g() { git -C "$REPO" "$@"; }
g fetch -q --tags origin || die "could not fetch from origin"
TO="$(g rev-parse --verify -q "$REF^{commit}")" || die "unknown version $REF"
SHORT="$(g rev-parse --short=7 "$TO")"
g diff --quiet HEAD -- . ':!package-lock.json' || die "$REPO has uncommitted changes"
say "$NAME: from $(g rev-parse --short=7 HEAD) to $SHORT ($REF)"
g checkout -q --detach "$TO"
"$ENGINE" restart -t 30 "$NAME" >/dev/null || die "$ENGINE could not restart $NAME"

# Wait until the worker reports the new version (it builds first, a few minutes on a fresh lock file).
URL="$(node "$REPO/scripts/jsonc.mjs" "$CFG" coordinatorUrl)"
WID="$(node "$REPO/scripts/jsonc.mjs" "$CFG" workerId)"
KEY="$(node "$REPO/scripts/jsonc.mjs" "$CFG" enrollmentToken 2>/dev/null || true)"; [ "$KEY" = "undefined" ] && KEY=""
# The container's name for the host is the host itself, seen from here.
URL="${URL/host.containers.internal/127.0.0.1}"; URL="${URL/host.docker.internal/127.0.0.1}"
CA="$DIR/home/config/coordinator-ca.pem"
[ -f "$CA" ] && URL="${URL/#http:/https:}"
for i in $(seq 1 180); do
  w="$(MAISON_KEY="$KEY" node "$REPO/scripts/coord-get.mjs" "$URL/api/workers/$WID" --ca "$CA" 2>/dev/null || true)"
  if [ -n "$w" ] && node -e '
      const w = JSON.parse(process.argv[1]);
      process.exit(w && w.online !== false && w.healthy !== false && (w.agentVersion || "").endsWith("+" + process.argv[2]) ? 0 : 1);
    ' "$w" "$SHORT" 2>/dev/null; then
    say "OK: maison $SHORT running (worker $WID in container $NAME)"
    exit 0
  fi
  sleep 2
done
die "$WID did not report $SHORT within 6 minutes; its log: $ENGINE logs $NAME"
