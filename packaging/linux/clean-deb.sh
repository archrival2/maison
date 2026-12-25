#!/bin/sh
# Install, upgrade and remove the .deb on a clean Ubuntu: a minimal root filesystem (no Node, no git, no compilers)
# under bubblewrap, with root mapped to you (no sudo). apt installs the package the way a user would, so its
# Depends (git) come from the archive; Node is added afterwards from nodejs.org's tarball, as a user would.
#
#   packaging/linux/clean-deb.sh OLD.deb NEW.deb [--node VERSION] [--cache DIR]
#
# OLD and NEW are two builds of the package, NEW the later one (the upgrade goes OLD -> NEW). Needs bwrap and
# unprivileged user namespaces. The clean root comes from clean-root.sh.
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
    *) echo "clean-deb: unknown argument $1" >&2; exit 2 ;;
  esac
  shift
done
. "$(dirname "$0")/clean-root.sh"
# The package's own output, in full: what apt prints from "Setting up maison" or "Removing maison" on (the
# maintainer scripts' messages), indented, so the job's log shows everything a user would see.
pkgout() { printf '%s\n' "$1" | sed -n '/^\(Setting up\|Removing\|Purging configuration files for\) maison/,$p' | sed 's/^/   | /'; }
mkdir -p "$ROOT/pkg"
cp "$OLD" "$ROOT/pkg/old.deb"
cp "$NEW" "$ROOT/pkg/new.deb"
step "clean root: Ubuntu 22.04.5 ($ARCH): node $(inroot 'command -v node || echo none'), git $(inroot 'command -v git || echo none')"
inroot "$APT update"
step "install OLD with apt (no Node on the machine)"
out=$(inroot "$APT install -y --no-install-recommends /pkg/old.deb 2>&1") || { echo "$out"; fail "apt couldn't install the package"; }
pkgout "$out"
echo "$out" | grep -q "No Node was found" || fail "postinst didn't say Node is missing"
inroot 'command -v git >/dev/null' || fail "git (Depends) wasn't installed"
inroot '[ "$(readlink /usr/bin/maison)" = /opt/maison/bin/maison ]' || fail "/usr/bin/maison isn't the link"
inroot 'dpkg -s maison | grep -E "^(Status|Version):"'
step "add Node $NODE from nodejs.org, then run maison"
add_node
inroot 'maison version' || fail "maison doesn't run"
inroot 'node /opt/maison/lib/worker.mjs --version' || fail "the worker bundle doesn't run"
inroot 'cd /opt/maison && sha256sum -c --quiet --strict /usr/share/maison/sha256sums' || fail "installed files don't match"
if inroot 'maison setup status --all-users --json' >/dev/null 2>&1; then
  inroot 'maison setup status --all-users --json'
else
  echo "(this build has no setup status yet)"
fi
step "upgrade OLD -> NEW"
out=$(inroot "$APT install -y --no-install-recommends /pkg/new.deb 2>&1") || { echo "$out"; fail "the upgrade failed"; }
pkgout "$out"
echo "$out" | grep -q "No Node was found" && fail "the upgrade's postinst didn't find Node in /usr/local/bin"
inroot 'dpkg -s maison | grep -E "^Version:"'
inroot 'cd /opt/maison && sha256sum -c --quiet --strict /usr/share/maison/sha256sums' || fail "upgraded files don't match"
step "remove"
# A data folder as setup makes it: the folder 700, the config file 600.
mkdir -p "$ROOT/root/.local/share/maison/config"
chmod 700 "$ROOT/root/.local/share/maison" "$ROOT/root/.local/share/maison/config"
echo '{}' > "$ROOT/root/.local/share/maison/config/worker.json"
chmod 600 "$ROOT/root/.local/share/maison/config/worker.json"
out=$(inroot "$APT remove -y maison 2>&1") || { echo "$out"; fail "apt couldn't remove the package"; }
pkgout "$out"
echo "$out" | grep -q "no supported Node" && fail "prerm didn't find Node in /usr/local/bin"
inroot '[ ! -e /opt/maison/lib/maison.mjs ] && [ ! -e /usr/bin/maison ]' || fail "program files are still there"
inroot '[ -f /root/.local/share/maison/config/worker.json ]' || fail "the data folder was removed"
inroot 'stat -c "%a %n" /root/.local/share/maison /root/.local/share/maison/config/worker.json && [ "$(stat -c %a /root/.local/share/maison/config/worker.json)" = 600 ]'
step "purge (removes the package's own configuration; the data folder stays)"
inroot "$APT install -y --no-install-recommends /pkg/new.deb >/dev/null 2>&1" || fail "reinstall before purge"
out=$(inroot "$APT purge -y maison 2>&1") || { echo "$out"; fail "apt couldn't purge the package"; }
pkgout "$out"
inroot 'dpkg -s maison >/dev/null 2>&1' && fail "the package is still known to dpkg after purge"
inroot 'stat -c "%a %n" /root/.local/share/maison /root/.local/share/maison/config/worker.json && [ "$(stat -c %a /root/.local/share/maison/config/worker.json)" = 600 ]' || fail "purge removed the data folder"
echo "PASS: installed with git from apt and without Node, ran with Node $NODE, upgraded, removed and purged with the data kept"
