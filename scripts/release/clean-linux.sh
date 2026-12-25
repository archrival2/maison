#!/bin/sh
# A release on a clean Linux: an Ubuntu minimal root filesystem (no Node, no compilers, no openssl, no git)
# under bubblewrap, with its own namespaces and nothing of the host's /usr. Maison's prerequisites are installed into
# it the way a user would (Node and git are never bundled): git with apt, Node from nodejs.org's own tarball. Then
# smoke.mjs runs the release with that Node, watching for anything compiled.
#
#   scripts/release/clean-linux.sh <release folder> [22.04|20.04] [--node VERSION] [--no-git] [--cache DIR]
#
# --node defaults to 22.19.0, the oldest Node the release runs on. --no-git leaves git out (a worker then
# refuses to start, saying git is required). Needs bwrap and unprivileged user namespaces. Everything fetched is
# checked: the root against the SHA-256 pinned below, Node against its release's SHASUMS256.txt.
set -eu
REL=$(cd "$1" && pwd)
shift
HERE=$(cd "$(dirname "$0")" && pwd)
UBUNTU=22.04
NODE=22.19.0
GIT=1
CACHE=${HOME}/.cache/maison-build
while [ $# -gt 0 ]; do
  case $1 in
    --no-git) GIT=0 ;;
    --node) NODE=$2; shift ;;
    --cache) CACHE=$2; shift ;;
    2[0-9].04) UBUNTU=$1 ;;
    *) echo "clean-linux: unknown argument $1" >&2; exit 2 ;;
  esac
  shift
done
case $UBUNTU-$(uname -m) in
  22.04-x86_64) ARCH=amd64 NARCH=x64 SHA=242cd8898b33ea806ef5f13b1076ed7c76f9f989d18384452f7166692438ff1a ;;
  22.04-aarch64 | 22.04-arm64) ARCH=arm64 NARCH=arm64 SHA=075d4abd2817a5023ab0a82f5cb314c5ec0aa64a9c0b40fd3154ca3bfdae979f ;;
  20.04-x86_64) ARCH=amd64 NARCH=x64 SHA=60e216b60947653dc8989be3821380268315b99b2959c29882781541bfe5a426 ;;
  20.04-aarch64 | 20.04-arm64) ARCH=arm64 NARCH=arm64 SHA=f9b999afb4c4b10193087ea8c11be36d688f19e609b05179b571f29357954b52 ;;
  *) echo "clean-linux: no root filesystem for Ubuntu $UBUNTU on $(uname -m)" >&2; exit 2 ;;
esac
mkdir -p "$CACHE/rootfs" "$CACHE/node"
fetch() { # url file sha256
  if [ ! -f "$2" ] || [ "$(sha256sum "$2" | cut -d' ' -f1)" != "$3" ]; then
    curl -sfL -o "$2.part" "$1"
    got=$(sha256sum "$2.part" | cut -d' ' -f1)
    [ "$got" = "$3" ] || { echo "clean-linux: $(basename "$2") has SHA-256 $got, not $3" >&2; rm -f "$2.part"; exit 1; }
    mv "$2.part" "$2"
  fi
}
FILE=ubuntu-base-$UBUNTU.5-base-$ARCH.tar.gz
fetch "https://cdimage.ubuntu.com/ubuntu-base/releases/$UBUNTU/release/$FILE" "$CACHE/rootfs/$FILE" "$SHA"
NFILE=node-v$NODE-linux-$NARCH.tar.xz
NSHA=$(curl -sfL "https://nodejs.org/dist/v$NODE/SHASUMS256.txt" | awk -v f="$NFILE" '$2 == f { print $1 }')
[ -n "$NSHA" ] || { echo "clean-linux: $NFILE is not in Node $NODE's SHASUMS256.txt" >&2; exit 1; }
fetch "https://nodejs.org/dist/v$NODE/$NFILE" "$CACHE/node/$NFILE" "$NSHA"

ROOT=$(mktemp -d)
trap 'chmod -R u+w "$ROOT" 2>/dev/null; rm -rf "$ROOT"' EXIT
# Device nodes can't be made without root, and bwrap gives the sandbox its own /dev anyway.
tar -xzf "$CACHE/rootfs/$FILE" -C "$ROOT" --exclude='./dev/*' 2>/dev/null || true
[ -x "$ROOT/bin/sh" ] || { echo "clean-linux: could not unpack $FILE" >&2; exit 1; }
# Node, as its own download page has it: the tarball into /usr/local.
tar -xJf "$CACHE/node/$NFILE" -C "$ROOT/usr/local" --strip-components=1 --exclude='*/include' --exclude='*/share/doc'
if [ $GIT = 1 ]; then
  # Network and a mapped root for apt only; the smoke run below has neither.
  bwrap --bind "$ROOT" / --dev /dev --proc /proc --tmpfs /tmp --ro-bind /etc/resolv.conf /etc/resolv.conf \
    --unshare-user --uid 0 --gid 0 --unshare-pid --unshare-ipc --die-with-parent --clearenv \
    --setenv PATH /usr/sbin:/usr/bin:/sbin:/bin --setenv DEBIAN_FRONTEND noninteractive --setenv HOME /root \
    /bin/sh -c 'apt-get -qq -o APT::Sandbox::User=root update && apt-get -qq -o APT::Sandbox::User=root install -y --no-install-recommends git >/dev/null' \
    || { echo "clean-linux: could not install git into the root" >&2; exit 1; }
fi
echo "clean root: Ubuntu $UBUNTU.5 ($ARCH); node $NODE from nodejs.org in /usr/local; git: $([ -x "$ROOT/usr/bin/git" ] && echo "from apt" || echo none); compilers: $(ls "$ROOT/usr/bin" | grep -cE '^(cc|gcc|g\+\+|clang|make)$'); openssl: $([ -x "$ROOT/usr/bin/openssl" ] && echo yes || echo none)"
exec bwrap --bind "$ROOT" / --dev /dev --proc /proc --tmpfs /tmp \
  --ro-bind "$REL" /opt/maison --ro-bind "$HERE/smoke.mjs" /opt/smoke.mjs \
  --unshare-all --die-with-parent --clearenv \
  --setenv PATH /usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin --setenv HOME /tmp/home --setenv LANG C.UTF-8 --setenv TMPDIR /tmp \
  /bin/sh -c 'mkdir -p /tmp/home && exec node /opt/smoke.mjs /opt/maison'
