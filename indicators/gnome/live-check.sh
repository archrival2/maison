#!/bin/bash
# Maison's live check of the GNOME extension, in a throwaway headless GNOME Shell that touches nothing of the user's:
#  - its own session bus: dbus-broker as this script's own child (systemd-socket-activate), never a unit of the
#    user's systemd manager; the launcher's own connection to "the user bus" goes to a filtered proxy that lets
#    nothing through, so an activation-environment update on the private bus (gnome-shell sends WAYLAND_DISPLAY)
#    can't reach the user's manager (an earlier version, a transient unit, wrote WAYLAND_DISPLAY=maison-check
#    into it). No service folders, so nothing can be started on demand;
#  - a system bus that answers nothing (xdg-dbus-proxy --filter): no GDM, logind or polkit, so the user's login
#    session is left alone;
#  - settings in a keyfile and temporary folders, the extension enabled there from the start.
# The user manager's environment is compared before and after; anything changed is put back as it was and reported.
# The script never calls set-environment or import-environment itself. Everything stops at the end.
# Needs gnome-shell 45+, a systemd user session, dbus-broker, systemd-socket-activate and xdg-dbus-proxy.
#
#   live-check.sh URL MACHINE FAIL_WORKER LONG_WORKER [URL2]
#
# With this machine's maison CLI it submits a failing job (on FAIL_WORKER) and a long one (on LONG_WORKER, cancelled
# through the extension), asks for MACHINE's worker on request and back, and with URL2 (a coordinator someone stops
# and restarts meanwhile) shows what the extension says. No timings: it shows that the extension works.
set -u
URL=$1 MACHINE=$2 FAILW=$3 LONGW=$4 URL2=${5:-}
UUID=maison-indicator@maison
HERE=$(cd "$(dirname "$0")" && pwd)
CLI=$(command -v maison || echo "$HOME/maison/bin/maison")
U=/run/user/$(id -u)
T=$(mktemp -d)
mkdir -p "$T/data/gnome-shell/extensions" "$T/home" "$T/config/glib-2.0/settings" "$T/cache" "$T/state" "$T/run"
chmod 700 "$T/run"
cp -r "$HERE/$UUID" "$T/data/gnome-shell/extensions/"
printf "[org/gnome/shell]\nenabled-extensions=['%s']\n" "$UUID" > "$T/config/glib-2.0/settings/keyfile"
conn() { printf '{"url":"%s","host":"%s","machine":"%s"}\n' "$1" "$(hostname | tr 'A-Z' 'a-z')" "$MACHINE" > "$T/home/connection.json"; }
conn "$URL"
say() { echo "$(date -u +%H:%M:%S) $*"; }
cmd() { echo "$*" >> "$T/home/commands"; }
mai() { (cd "$HERE/../.." && MAISON_URL=$URL "$CLI" "$@" 2>&1); }
SH='' PX='' BX='' NX=''
# The user manager's environment now, to compare at the end.
XDG_RUNTIME_DIR=$U systemctl --user show-environment 2>/dev/null | sort > "$T/env.before"
restore_env() {
  XDG_RUNTIME_DIR=$U systemctl --user show-environment 2>/dev/null | sort > "$T/env.after"
  cmp -s "$T/env.before" "$T/env.after" && { say "the user manager's environment is unchanged"; return; }
  say "the user manager's environment changed; putting it back:"
  # Only what changed: a variable that was there gets its old value back, a new one is removed.
  while IFS= read -r l; do
    k=${l%%=*}
    if grep -q "^$k=" "$T/env.before"; then
      XDG_RUNTIME_DIR=$U systemctl --user set-environment "$(grep "^$k=" "$T/env.before" | head -1)" && say "  $k restored"
    else
      XDG_RUNTIME_DIR=$U systemctl --user unset-environment "$k" && say "  $k removed"
    fi
  done < <(comm -13 "$T/env.before" "$T/env.after")
  while IFS= read -r l; do
    k=${l%%=*}
    grep -q "^$k=" "$T/env.after" || { XDG_RUNTIME_DIR=$U systemctl --user set-environment "$l" && say "  $k restored"; }
  done < <(comm -23 "$T/env.before" "$T/env.after")
}
cleanup() {
  if [ -n "$SH" ]; then
    kill "$SH" 2>/dev/null
    for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$SH" 2>/dev/null || break; sleep 0.5; done
    kill -9 "$SH" 2>/dev/null
  fi
  # Anything the shell started on its bus (ibus-daemon...): only processes whose bus is this run's.
  for p in $(pgrep -u "$(id -u)"); do
    tr '\0' '\n' < "/proc/$p/environ" 2>/dev/null | grep -qx "DBUS_SESSION_BUS_ADDRESS=unix:path=$T/run/bus" && kill "$p" 2>/dev/null
  done
  for p in $BX $NX $PX; do kill "$p" 2>/dev/null; done
  pkill -f "config-file $T/bus.conf" 2>/dev/null
  restore_env
  say "--- the shell's log: the extension's lines and errors"
  grep -aE "maison-indicator|JS ERROR|$UUID" "$T/shell.log" | sed 's/^/  /'
  rm -rf "$T"
}
trap cleanup EXIT
trap 'exit 1' TERM INT HUP

cat > "$T/bus.conf" <<'CONF'
<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN" "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <policy context="default">
    <allow send_destination="*"/>
    <allow own="*"/>
  </policy>
</busconfig>
CONF
# The launcher's "user bus" connection: a proxy of the real one that lets nothing through.
xdg-dbus-proxy "unix:path=$U/bus" "$T/run/nothing" --filter &
NX=$!
for _ in $(seq 1 20); do [ -S "$T/run/nothing" ] && break; sleep 0.1; done
systemd-socket-activate -E XDG_RUNTIME_DIR="$T/run" -E DBUS_SESSION_BUS_ADDRESS="unix:path=$T/run/nothing" -E PATH \
  -l "$T/run/bus" dbus-broker-launch --scope user --config-file "$T/bus.conf" > "$T/bus.log" 2>&1 &
BX=$!
xdg-dbus-proxy "unix:path=/run/dbus/system_bus_socket" "$T/run/system" --filter &
PX=$!
for _ in $(seq 1 20); do [ -S "$T/run/system" ] && break; sleep 0.1; done
if [ ! -S "$T/run/system" ]; then say "no filtered system bus: not starting a shell"; exit 1; fi
env -u DISPLAY -u WAYLAND_DISPLAY -u XDG_SESSION_ID XDG_DATA_HOME="$T/data" XDG_CONFIG_HOME="$T/config" \
  XDG_CACHE_HOME="$T/cache" XDG_STATE_HOME="$T/state" XDG_RUNTIME_DIR="$T/run" GSETTINGS_BACKEND=keyfile \
  DBUS_SESSION_BUS_ADDRESS="unix:path=$T/run/bus" DBUS_SYSTEM_BUS_ADDRESS="unix:path=$T/run/system" \
  MAISON_INDICATOR_DEV=1 MAISON_INDICATOR_HOME="$T/home" \
  gnome-shell --headless --no-x11 --virtual-monitor 1280x800 --wayland-display maison-check > "$T/shell.log" 2>&1 &
SH=$!
for _ in $(seq 1 60); do grep -aq "maison-indicator: connected" "$T/shell.log" && break; kill -0 "$SH" 2>/dev/null || break; sleep 1; done
if ! grep -aq "maison-indicator: connected" "$T/shell.log"; then
  say "the extension didn't connect"; grep -aE "GNOME Shell started|JS ERROR|$UUID|maison" "$T/shell.log" | head -n 20; exit 1
fi
say "headless $(gnome-shell --version), the extension enabled and connected"
cmd state; sleep 1

say "failing job from this machine: $(mai run . --worker "$FAILW" --type shell --action run --command 'node -e "process.exit(3)"' --wait 30 | grep -oE 'j-[0-9a-f]{10}' | head -1)"
sleep 2
LONG=$(mai run . --worker "$LONGW" --type shell --action run --command 'node -e "setTimeout(()=>{},60000)"' --wait 1 | grep -oE 'j-[0-9a-f]{10}' | head -1)
say "long job $LONG"
sleep 4; cmd state; sleep 1
say "cancel $LONG through the extension"; cmd cancel "$LONG"; sleep 4
say "after cancel: $(mai job "$LONG" | head -1)"
say "mode on-request, then normal, through the extension"; cmd mode on-request; sleep 8; cmd state; sleep 1
cmd mode normal; sleep 8; cmd state; sleep 1

if [ -n "$URL2" ]; then
  conn "$URL2"; cmd reconnect
  say "PHASE B: the extension now watches $URL2: stop it and start it again"
  for _ in $(seq 1 30); do sleep 2; cmd state; done
fi
say "done; stopping the shell"
