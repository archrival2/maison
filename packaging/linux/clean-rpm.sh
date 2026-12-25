#!/bin/sh
# Build the .rpm and install, upgrade and erase it on a clean root, with no sudo. The pool has no RPM-based machine
# yet, so the root is the same clean Ubuntu as clean-deb.sh's, with the rpm tools from apt. rpm keeps its own
# database there, so the install uses --nodeps (git and Node are installed, but in dpkg's database). A Fedora or
# RHEL machine runs the same package with dnf in the clean-VM runs.
#
#   packaging/linux/clean-rpm.sh OLD_TREE NEW_TREE [--node VERSION] [--cache DIR]
#
# OLD_TREE and NEW_TREE are release folders (maison-<version>/), NEW the later build. Run from the checkout after
# `npm run build` (build-rpm.mjs reads the Node rule from packages/shared/dist). Needs bwrap and user namespaces.
set -eu
OLDT=$(cd "$1" && pwd)
NEWT=$(cd "$2" && pwd)
shift 2
NODE=22.19.0
CACHE=${HOME}/.cache/maison-build
while [ $# -gt 0 ]; do
  case $1 in
    --node) NODE=$2; shift ;;
    --cache) CACHE=$2; shift ;;
    *) echo "clean-rpm: unknown argument $1" >&2; exit 2 ;;
  esac
  shift
done
SRC=$(cd "$(dirname "$0")/../.." && pwd)
. "$(dirname "$0")/clean-root.sh"
mkdir -p "$ROOT/src" "$ROOT/trees/old" "$ROOT/trees/new" "$ROOT/out"
BWRAP_EXTRA="--ro-bind $SRC /src --ro-bind $OLDT /trees/old --ro-bind $NEWT /trees/new"

step "clean root: Ubuntu 22.04.5 ($ARCH), with rpm from apt, git, and Node $NODE from nodejs.org"
inroot "$APT update && $APT install -y --no-install-recommends rpm git >/dev/null"
add_node
inroot 'rpm --version && rpmbuild --version && node --version'

step "build OLD and NEW"
inroot 'cd /src && node packaging/linux/build-rpm.mjs /trees/old --out /out/old && node packaging/linux/build-rpm.mjs /trees/new --out /out/new' || fail "rpmbuild"
OLDR=$(cd "$ROOT/out/old" && ls *.rpm)
NEWR=$(cd "$ROOT/out/new" && ls *.rpm)
inroot "rpm -qp --qf '%{NAME} %{VERSION}-%{RELEASE} %{ARCH}\n' /out/old/$OLDR /out/new/$NEWR"
inroot "rpm -qp --requires /out/new/$NEWR | grep -v '^rpmlib('" | sed 's/^/   requires: /'
inroot "rpm -qp --recommends /out/new/$NEWR" | sed 's/^/   recommends: /'
inroot "rpm -qp --requires /out/new/$NEWR" | grep -qx 'git' || fail "doesn't require git"
inroot "rpm -qp --recommends /out/new/$NEWR" | grep -q '^nodejs >= 22.19' || fail "doesn't recommend nodejs >= 22.19"
inroot "rpm -qlp /out/new/$NEWR" | grep -qx /usr/bin/maison || fail "no /usr/bin/maison"
inroot "rpm -qlp /out/new/$NEWR" | grep -qiE 'node(\.exe)?$|winsw|nssm|\.node$' && fail "a third-party program is inside"

step "rpm's version order: a test build before its release, test builds by build time"
OV=$(inroot "rpm -qp --qf '%{VERSION}' /out/old/$OLDR")
NV=$(inroot "rpm -qp --qf '%{VERSION}' /out/new/$NEWR")
for pair in "0.1.0 $OV" "$OV $NV" "$NV 0.2.0" "0.2.0 0.2.1~test202701020000.fedcba9" "0.2.1~test202701020000.fedcba9 0.2.1" "0.2.1 0.10.0"; do
  set -- $pair
  r=$(inroot "rpm --eval '%{lua: print(rpm.vercmp(\"$1\", \"$2\"))}'")
  echo "   $1 < $2: $([ "$r" = -1 ] && echo yes || echo "NO ($r)")"
  [ "$r" = -1 ] || fail "rpm sorts $1 after $2"
done

step "install OLD"
out=$(inroot "rpm -i --nodeps /out/old/$OLDR 2>&1") || { echo "$out"; fail "rpm -i"; }
printf '%s\n' "$out" | sed 's/^/   | /'
inroot 'maison version' || fail "maison doesn't run"
inroot 'cd /opt/maison && sha256sum -c --quiet --strict /usr/share/maison/sha256sums' || fail "installed files don't match"
inroot 'stat -c "%U:%G %a %n" /opt/maison/bin/maison /opt/maison/lib/maison.mjs'
step "upgrade OLD -> NEW"
out=$(inroot "rpm -U --nodeps /out/new/$NEWR 2>&1") || { echo "$out"; fail "rpm -U"; }
printf '%s\n' "$out" | sed 's/^/   | /'
inroot "rpm -q maison"
inroot 'cd /opt/maison && sha256sum -c --quiet --strict /usr/share/maison/sha256sums' || fail "upgraded files don't match"
step "erase"
# A data folder as setup makes it: the folder 700, the config file 600.
mkdir -p "$ROOT/root/.local/share/maison/config"
chmod 700 "$ROOT/root/.local/share/maison" "$ROOT/root/.local/share/maison/config"
echo '{}' > "$ROOT/root/.local/share/maison/config/worker.json"
chmod 600 "$ROOT/root/.local/share/maison/config/worker.json"
out=$(inroot "rpm -e maison 2>&1") || { echo "$out"; fail "rpm -e"; }
printf '%s\n' "$out" | sed 's/^/   | /'
inroot '[ ! -e /opt/maison/lib/maison.mjs ] && [ ! -e /usr/bin/maison ]' || fail "program files are still there"
inroot 'stat -c "%a %n" /root/.local/share/maison /root/.local/share/maison/config/worker.json && [ "$(stat -c %a /root/.local/share/maison/config/worker.json)" = 600 ]' || fail "the data folder was removed"
echo "PASS: built OLD and NEW with rpmbuild, rpm orders them right, installed, ran with Node $NODE, upgraded, erased with the data kept"
