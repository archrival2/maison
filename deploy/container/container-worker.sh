#!/bin/bash
# The container's entry point: build the mounted Maison checkout when it changed, then run the worker. The host
# updates the checkout and restarts the container (scripts/container-update.sh), so a restart picks up the new version.
#
#   MAISON_CHECKOUT  the mounted checkout (required)
#   MAISON_HOME      the worker's data folder, its config/worker.json made by maison-worker init --join (required)
#   MAISON_WORK      where jobs' repositories and workspaces go (default /work: keep it on the container's own disk)
set -euo pipefail
: "${MAISON_CHECKOUT:?set MAISON_CHECKOUT to the mounted Maison checkout}"
: "${MAISON_HOME:?set MAISON_HOME to the data folder of the worker}"
export MAISON_WORK="${MAISON_WORK:-/work}"
cd "$MAISON_CHECKOUT"
git config --global --add safe.directory "$MAISON_CHECKOUT" 2>/dev/null || true
# node_modules and the build belong to this container's OS and CPU: kept apart from the host's by a stamp.
stamp="$MAISON_HOME/container-build-$(uname -m)"
want="$(git rev-parse HEAD 2>/dev/null || echo unknown) $(sha256sum package-lock.json | cut -c1-16)"
if [ "$(cat "$stamp" 2>/dev/null)" != "$want" ]; then
  echo "maison-container: building $(git describe --tags --always 2>/dev/null) for $(uname -m)"
  npm ci --no-audit --no-fund --loglevel=error
  npm run build
  echo "$want" > "$stamp"
fi
if [ "${1:-run}" = "init" ]; then shift; exec node packages/worker/dist/index.js init "$@"; fi
exec node packages/worker/dist/index.js run
