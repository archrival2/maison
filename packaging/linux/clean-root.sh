# Shared by clean-deb.sh and clean-tarball.sh (sourced): an Ubuntu 22.04 minimal root filesystem in $ROOT, with
# Node $NODE's tarball fetched into $CACHE (added to the root by add_node). The root filesystem's SHA-256 is pinned
# (the same pins as scripts/release/clean-linux.sh); Node is checked against its release's SHASUMS256.txt.
case $(uname -m) in
  x86_64) ARCH=amd64 NARCH=x64 SHA=242cd8898b33ea806ef5f13b1076ed7c76f9f989d18384452f7166692438ff1a ;;
  aarch64 | arm64) ARCH=arm64 NARCH=arm64 SHA=075d4abd2817a5023ab0a82f5cb314c5ec0aa64a9c0b40fd3154ca3bfdae979f ;;
  *) echo "clean-root: no root filesystem for $(uname -m)" >&2; exit 2 ;;
esac
mkdir -p "$CACHE/rootfs" "$CACHE/node"
fetch() { # url file sha256
  if [ ! -f "$2" ] || [ "$(sha256sum "$2" | cut -d' ' -f1)" != "$3" ]; then
    curl -sfL -o "$2.part" "$1"
    got=$(sha256sum "$2.part" | cut -d' ' -f1)
    [ "$got" = "$3" ] || { echo "clean-root: $(basename "$2") has SHA-256 $got, not $3" >&2; rm -f "$2.part"; exit 1; }
    mv "$2.part" "$2"
  fi
}
FILE=ubuntu-base-22.04.5-base-$ARCH.tar.gz
fetch "https://cdimage.ubuntu.com/ubuntu-base/releases/22.04/release/$FILE" "$CACHE/rootfs/$FILE" "$SHA"
NFILE=node-v$NODE-linux-$NARCH.tar.xz
NSHA=$(curl -sfL "https://nodejs.org/dist/v$NODE/SHASUMS256.txt" | awk -v f="$NFILE" '$2 == f { print $1 }')
[ -n "$NSHA" ] || { echo "clean-root: $NFILE is not in Node $NODE's SHASUMS256.txt" >&2; exit 1; }
fetch "https://nodejs.org/dist/v$NODE/$NFILE" "$CACHE/node/$NFILE" "$NSHA"

ROOT=$(mktemp -d)
trap 'chmod -R u+w "$ROOT" 2>/dev/null; rm -rf "$ROOT"' EXIT
tar -xzf "$CACHE/rootfs/$FILE" -C "$ROOT" --exclude='./dev/*' 2>/dev/null || true
[ -x "$ROOT/bin/sh" ] || { echo "clean-root: could not unpack $FILE" >&2; exit 1; }
add_node() { tar -xJf "$CACHE/node/$NFILE" -C "$ROOT/usr/local" --strip-components=1 --exclude='*/include' --exclude='*/share/doc'; }
# As root in the clean system (mapped to you), with the network for apt.
inroot() {
  # shellcheck disable=SC2086 # BWRAP_EXTRA is a list of bwrap arguments (paths without spaces)
  bwrap --bind "$ROOT" / ${BWRAP_EXTRA:-} --dev /dev --proc /proc --tmpfs /tmp --ro-bind /etc/resolv.conf /etc/resolv.conf \
    --unshare-user --uid 0 --gid 0 --unshare-pid --unshare-ipc --die-with-parent --clearenv \
    --setenv PATH /usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin --setenv DEBIAN_FRONTEND noninteractive \
    --setenv HOME /root --setenv LANG C.UTF-8 /bin/sh -c "$1"
}
APT="apt-get -qq -o APT::Sandbox::User=root"
step() { echo "== $1"; }
fail() { echo "FAIL: $1" >&2; exit 1; }

