#!/bin/bash
# A staging Maison beside production, on this Mac: its own checkout, data folder and port, no mDNS, so
# production workers never see it and nothing is shared.
#
#   scripts/staging.sh start [REF]   check out REF (default: HEAD) in <parent>/maison-staging, data in
#                                    <parent>/maison-staging-data, coordinator on :7879 and one local worker
#   scripts/staging.sh stop
#   scripts/staging.sh status
#
# Use it with:  MAISON_URL=http://127.0.0.1:7879 maison push / workers / ...
# A remote worker can join with: worker init --url http://<this-mac>:7879 (in its own data folder).
set -euo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd -P)"
PARENT="$(dirname "$REPO")"
STAGE="$PARENT/maison-staging"
DATA="$PARENT/maison-staging-data"
PORT="${MAISON_STAGING_PORT:-7879}"
NODE="${MAISON_NODE:-$(command -v node)}"
RUN="$DATA/run"
say() { printf '%s %s\n' "$(date '+%H:%M:%S')" "$*"; }
alive() { [ -f "$RUN/$1.pid" ] && kill -0 "$(cat "$RUN/$1.pid")" 2>/dev/null; }

stop() {
  for r in worker coordinator; do
    if alive "$r"; then
      kill "$(cat "$RUN/$r.pid")"
      for _ in $(seq 1 40); do alive "$r" || break; sleep 0.5; done
      say "stopped staging $r"
    fi
    rm -f "$RUN/$r.pid"
  done
}

status() {
  for r in coordinator worker; do
    if alive "$r"; then say "$r: running (pid $(cat "$RUN/$r.pid"))"; else say "$r: stopped"; fi
  done
  curl -fsS -m 3 "http://127.0.0.1:$PORT/api/status" 2>/dev/null | "$NODE" -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const j = JSON.parse(s);
      console.log(`coordinator ${j.coordinator.version}+${j.coordinator.commit} on :'"$PORT"', data '"$DATA"'`);
      for (const w of j.workers) console.log(`  ${w.online ? "online " : "offline"} ${w.id} ${w.version}${w.upToDate ? "" : " (out of date)"} slots ${w.slots.used}/${w.slots.max}`);
      console.log(`  ${j.jobs.length} recent jobs, ${j.queue.length} queued`);
    });' || true
}

start() {
  local ref="${1:-HEAD}" sha
  sha="$(git -C "$REPO" rev-parse --verify "$ref^{commit}")"
  stop
  if [ -d "$STAGE" ]; then
    git -C "$STAGE" checkout -q --force --detach "$sha"
  else
    git -C "$REPO" worktree add -q --detach "$STAGE" "$sha"
  fi
  # Reuse production's node_modules as a starting point (relative workspace links still work), then install.
  if [ ! -d "$STAGE/node_modules" ] && [ -d "$REPO/node_modules" ]; then cp -R "$REPO/node_modules" "$STAGE/node_modules"; fi
  say "staging at $(git -C "$STAGE" rev-parse --short=7 HEAD) ($ref): npm install + build"
  (cd "$STAGE" && npm install --no-audit --no-fund --loglevel=error >/dev/null && npm run build --silent >/dev/null)
  git -C "$STAGE" checkout -q -- package-lock.json 2>/dev/null || true
  mkdir -p "$DATA/config" "$DATA/logs" "$RUN"
  export MAISON_HOME="$DATA"
  "$NODE" "$STAGE/packages/coordinator/dist/index.js" init >/dev/null
  # Own port, no mDNS: production workers never discover it.
  "$NODE" -e '
    const fs = require("fs"), f = process.argv[1], port = +process.argv[2];
    const c = JSON.parse(fs.readFileSync(f, "utf8"));
    Object.assign(c, { port, mdns: false, publicUrl: `http://${require("os").hostname().replace(/\.local$/, "")}.local:${port}` });
    fs.writeFileSync(f, JSON.stringify(c, null, 2) + "\n");' "$DATA/config/coordinator.json" "$PORT"
  # A worker key like any other worker's (no reading the coordinator's config).
  [ -f "$DATA/config/worker.json" ] || "$NODE" "$STAGE/packages/coordinator/dist/index.js" key create staging-worker --scopes worker 2>/dev/null |
    "$NODE" "$STAGE/packages/worker/dist/index.js" init --token-stdin \
    --url "http://127.0.0.1:$PORT" --id "$(hostname -s | tr '[:upper:]' '[:lower:]')-staging" --max-jobs 1 >/dev/null
  MAISON_LOG_FILE="$DATA/logs/coordinator.log" nohup "$NODE" "$STAGE/packages/coordinator/dist/index.js" run >/dev/null 2>&1 &
  echo $! >"$RUN/coordinator.pid"
  for _ in $(seq 1 40); do curl -fsS -m 1 "http://127.0.0.1:$PORT/api/workers" >/dev/null 2>&1 && break; sleep 0.5; done
  MAISON_LOG_FILE="$DATA/logs/worker.log" nohup "$NODE" "$STAGE/packages/worker/dist/index.js" run >/dev/null 2>&1 &
  echo $! >"$RUN/worker.pid"
  for _ in $(seq 1 60); do
    curl -fsS -m 1 "http://127.0.0.1:$PORT/api/workers" 2>/dev/null | grep -q '"online":true' && break
    sleep 0.5
  done
  status
}

case "${1:-status}" in
  start) shift; start "$@" ;;
  stop) stop ;;
  status) status ;;
  *) echo "usage: $0 start [REF] | stop | status" >&2; exit 2 ;;
esac
