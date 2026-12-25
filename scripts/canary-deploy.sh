#!/bin/bash
# Deploy a release as a canary, one machine at a time, stopping at the first failure (RUNBOOK "Release a version").
#
#   scripts/canary-deploy.sh RELEASE [PLAN]
#
# RELEASE is a release on the coordinator (maison update list: its tag, id, version or commit), which each machine
# installs with `maison update {release}`. A tag that the coordinator has no release of is looked up in the
# git checkout next to this one instead, for machines that still update from git (docs/checkout.md).
#
# PLAN (default: $MAISON_DEPLOY_PLAN, else <parent of this checkout>/maison-deploy-plan.txt) lists the machines in
# order, one per line: "<worker id>|<command that updates it to {release}>" ("#" starts a comment; {tag} is the
# same as {release}). Each machine must print "OK: maison <the release's commit>" and then pass a smoke job
# (`node --version` pinned to it) before the next is touched; anything else stops the deploy and says where. Takes and
# releases the deploy lock next to the checkout ($MAISON_DEPLOY_LOCK to put it elsewhere).
# A machine that runs only the coordinator (Linux or Windows, no worker) is the line "coordinator|<command>":
# its update prints "OK: coordinator <commit>" (or "OK: maison <commit>"), and instead of a smoke job the coordinator
# must report that commit (maison version --coordinator) within 60 s. Run this from any machine whose `maison` CLI
# reaches the pool; the commands in the plan reach the machines (ssh for the others).
set -uo pipefail
TAG=${1:?usage: scripts/canary-deploy.sh RELEASE [PLAN]}
HERE=$(cd "$(dirname "$0")/.." && pwd)
PARENT=$(dirname "$HERE")
PLAN=${2:-${MAISON_DEPLOY_PLAN:-$PARENT/maison-deploy-plan.txt}}
[ -f "$PLAN" ] || { echo "no deploy plan at $PLAN (lines: worker-id|update command with {release})"; exit 2; }
PLAN=$(cd "$(dirname "$PLAN")" && pwd)/$(basename "$PLAN")
LIVE=${MAISON_LIVE_CHECKOUT:-$PARENT/maison}
LOCK=${MAISON_DEPLOY_LOCK:-$PARENT/maison-deploy.lock}
WHO=${MAISON_DEPLOYER:-$(whoami)}
mkdir "$LOCK" 2>/dev/null || { echo "deploy lock held: $(cat "$LOCK/owner" 2>/dev/null)"; exit 1; }
echo "$WHO, deploying $TAG, started $(date -u +%FT%TZ)" > "$LOCK/owner"
trap 'rm -f "$LOCK/owner"; rmdir "$LOCK"; echo "deploy lock released"' EXIT
# The commit every machine must report: the coordinator's release of RELEASE, else the tag in the git checkout.
release_commit() {
  maison update list --json 2>/dev/null </dev/null | node -e '
    let d = ""; process.stdin.on("data", (c) => (d += c)).on("end", () => {
      const ref = process.argv[1];
      const rs = (JSON.parse(d || "{}").releases || []).filter((r) => r.complete);
      const r = rs.find((x) => x.id === ref) || rs.find((x) => x.tag === ref) || rs.find((x) => x.version === ref) || (/^[0-9a-f]{7,40}$/.test(ref) ? rs.find((x) => x.commit.startsWith(ref)) : undefined);
      if (r) console.log(r.commit.slice(0, 7));
    });' "$1"
}
want=$(release_commit "$TAG")
if [ -n "$want" ]; then
  echo "release $TAG on the coordinator: commit $want"
  cd "$HERE" || exit 2 # the smoke job runs from this checkout
else
  cd "$LIVE" || { echo "the coordinator has no release $TAG (maison update list), and there is no checkout at $LIVE"; exit 1; }
  git fetch -q --tags origin || { echo "git fetch failed in $LIVE"; exit 1; }
  want=$(git rev-parse --short=7 "$TAG^{commit}") || { echo "no release or tag $TAG"; exit 1; }
fi

smoke() {
  local out rc
  out=$(maison run . --worker "$1" --type shell --action run --wait 50 --command "node --version" 2>&1 </dev/null); rc=$?
  echo "  $(head -1 <<<"$out")"
  if [ $rc -ne 0 ] || [[ "$out" != passed:* ]]; then
    echo "STOPPED: the smoke job failed on $1 (exit $rc); machines after it were not touched:"
    head -5 <<<"$out" | sed 's/^/  /'
    exit 1
  fi
}

coordinator_reports() {
  local v=""
  for _ in $(seq 30); do
    v=$(maison version --coordinator 2>&1 </dev/null) && [[ "$v" == *" $want"* ]] && { echo "  $v"; return 0; }
    sleep 2
  done
  echo "STOPPED: the coordinator doesn't report $want after its update (last: $v); machines after it were not touched"
  exit 1
}

done_n=0
while IFS='|' read -r worker cmd; do
  worker="${worker#"${worker%%[![:space:]]*}"}"
  worker="${worker%"${worker##*[![:space:]]}"}"
  { [ -z "$worker" ] || [[ "$worker" == \#* ]]; } && continue
  echo "== $worker"
  cmd=${cmd//\{release\}/$TAG}
  out=$(bash -c "${cmd//\{tag\}/$TAG}" 2>&1 </dev/null); rc=$?
  echo "  $(tail -1 <<<"$out")"
  if [ $rc -ne 0 ] || ! grep -Eq "OK: (maison|coordinator) $want" <<<"$out"; then
    echo "STOPPED: updating $worker failed (exit $rc, want commit $want); machines after it were not touched:"
    tail -8 <<<"$out" | sed 's/^/  /'
    exit 1
  fi
  if [ "$worker" = coordinator ]; then coordinator_reports; else smoke "$worker"; fi
  done_n=$((done_n + 1))
done < "$PLAN"
[ "$done_n" -gt 0 ] || { echo "STOPPED: no machine in $PLAN"; exit 1; }
echo "DEPLOYED $TAG ($want) to $done_n machine(s) in $PLAN"
