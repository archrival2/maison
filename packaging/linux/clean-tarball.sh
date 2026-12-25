#!/bin/sh
# Install, update and remove Maison from its tarball on a clean Ubuntu, as packaging/README.md describes: Node from
# nodejs.org's tarball and git from apt (the prerequisites), nothing else, under bubblewrap with no sudo.
#
#   packaging/linux/clean-tarball.sh OLD.tar.gz NEW.tar.gz [--node VERSION] [--cache DIR]
#
# Each archive needs its .sha256 beside it. NEW is the later version. Needs bwrap and unprivileged user namespaces.
set -eu
OLD=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
NEW=$(cd "$(dirname "$2")" && pwd)/$(basename "$2")
shift 2
NODE=22.19.0
CACHE=${HOME}/.cache/maison-build
while [ $# -gt 0 ]; do
  case $1 in
    --node) NODE=$2; shift ;;
    --cache) CACHE=$2; shift ;;
    *) echo "clean-tarball: unknown argument $1" >&2; exit 2 ;;
  esac
  shift
done
. "$(dirname "$0")/clean-root.sh"
mkdir -p "$ROOT/dl/old" "$ROOT/dl/new"
cp "$OLD" "$OLD.sha256" "$ROOT/dl/old/"
cp "$NEW" "$NEW.sha256" "$ROOT/dl/new/"
OLDV=$(basename "$OLD" .tar.gz)
NEWV=$(basename "$NEW" .tar.gz)

step "clean root: Ubuntu 22.04.5 ($ARCH); prerequisites: git from apt, Node $NODE from nodejs.org"
inroot "$APT update && $APT install -y --no-install-recommends git >/dev/null"
add_node
inroot 'node --version && git --version'
compilers=$(ls "$ROOT/usr/bin" | grep -cE '^(cc|gcc|g\+\+|clang|make)$' || true)
[ "$compilers" = 0 ] || fail "the clean root has a compiler"

step "install $OLDV, as packaging/README.md says"
inroot "cd /dl/old && sha256sum -c $OLDV.tar.gz.sha256" || fail "the archive's checksum"
inroot "mkdir -p ~/.local/opt ~/.local/bin && tar -xzf /dl/old/$OLDV.tar.gz -C ~/.local/opt && ln -sfn ~/.local/opt/$OLDV/bin/maison ~/.local/bin/maison"
run() { inroot "PATH=\$HOME/.local/bin:\$PATH; $1"; }
run 'maison version' || fail "maison doesn't run"
run "node ~/.local/opt/$OLDV/lib/worker.mjs --version" || fail "the worker bundle doesn't run"
run "cd ~/.local/opt/$OLDV && node -e 'const m = require(\"./manifest.json\"), c = require(\"crypto\"), fs = require(\"fs\"); for (const [f, h] of Object.entries(m.files)) if (c.createHash(\"sha256\").update(fs.readFileSync(f)).digest(\"hex\") !== h) { console.error(\"changed: \" + f); process.exit(1); } console.log(Object.keys(m.files).length + \" files match the manifest\")'" || fail "unpacked files don't match the manifest"
if run 'maison setup status --json' >/dev/null 2>&1; then run 'maison setup status --json'; else echo "(this build has no setup status yet)"; fi
if run 'maison setup prereqs --json' >/dev/null 2>&1; then run 'maison setup prereqs --json'; else echo "(this build has no setup prereqs yet)"; fi

step "update to $NEWV"
inroot "cd /dl/new && sha256sum -c $NEWV.tar.gz.sha256" || fail "the new archive's checksum"
inroot "tar -xzf /dl/new/$NEWV.tar.gz -C ~/.local/opt && ln -sfn ~/.local/opt/$NEWV/bin/maison ~/.local/bin/maison"
run 'maison version' || fail "maison doesn't run after the update"
inroot "[ \"\$(readlink -f ~/.local/bin/maison)\" = \"\$(readlink -f ~/.local/opt/$NEWV/bin/maison)\" ]" || fail "the link still points at the old version"
[ "$OLDV" = "$NEWV" ] || inroot "rm -rf ~/.local/opt/$OLDV"

step "remove"
# A data folder as setup makes it: the folder 700, the config file 600.
mkdir -p "$ROOT/root/.local/share/maison/config"
chmod 700 "$ROOT/root/.local/share/maison" "$ROOT/root/.local/share/maison/config"
echo '{}' > "$ROOT/root/.local/share/maison/config/worker.json"
chmod 600 "$ROOT/root/.local/share/maison/config/worker.json"
inroot "rm -rf ~/.local/opt/$NEWV ~/.local/bin/maison"
inroot '! command -v maison && stat -c "%a %n" ~/.local/share/maison ~/.local/share/maison/config/worker.json && [ "$(stat -c %a ~/.local/share/maison/config/worker.json)" = 600 ]' || fail "remove"
echo "PASS: checked, unpacked and ran $OLDV with Node $NODE and git only, updated to $NEWV, removed with the data kept"
