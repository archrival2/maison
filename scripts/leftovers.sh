#!/bin/bash
# List what Maison, or Buildmesh before the rename, left on this Mac or Linux machine. It only reads: it deletes,
# stops and changes nothing, so it is safe to run before and after a reinstall, and as any user.
#
#   scripts/leftovers.sh [DIR ...]
#
# It lists the services (launchd agents and daemons, systemd units) and the program folder each one runs from (the
# checkout or release in its ProgramArguments or ExecStart, wherever it is), the helper's sign-in item, the `maison`,
# `maison-helper` and `buildmesh` commands on PATH, the install and data folders in their usual places, the job
# accounts, and every folder named maison* or buildmesh* in each DIR (such as the folder a checkout is in). Each
# line is "<kind>  <what>  <size or detail>". Remove what it lists with `maison setup uninstall`, the
# packages' uninstallers, or by hand.
set -uo pipefail

case "${1:-}" in --help|-h) sed -n '2,/^set -uo/{/^#/s/^# \{0,1\}//p;}' "$0"; exit 0 ;; esac
OS="$(uname -s)"
line() { printf '%-9s %s%s\n' "$1" "$2" "${3:+  ($3)}"; }
size() { du -sh "$1" 2>/dev/null | cut -f1; }
folder() {
  [ -e "$1" ] || [ -L "$1" ] || return 0
  if [ -L "$1" ]; then line link "$1" "-> $(readlink "$1")"
  elif [ -d "$1" ]; then line folder "$1" "$(size "$1" | tr -d ' ')"
  else line file "$1" "$(size "$1" | tr -d ' ')"; fi
}
named='(^|[./-])(maison|buildmesh)'
PROGRAMS=()

# The folder a service's program lives in, from the script it runs: a checkout's packages/<x>/dist/..., a release's
# lib/<x>.mjs (through current or not), else the script's own folder.
progdir() {
  case "$1" in
    */packages/*/dist/*) printf '%s\n' "${1%%/packages/*}" ;;
    */lib/*.mjs) printf '%s\n' "${1%/lib/*}" ;;
    *) dirname "$1" ;;
  esac
}
# The scripts a service file runs, wherever it names them: a plist's <string>, a unit's ExecStart, or inside the
# sh -c line some installers wrote. Any absolute path ending in .js or .mjs; one that holds a space only as a whole
# <string> or in quotes.
scripts_of() {
  { grep -oE '<string>/[^<]*\.m?js</string>' "$1" | sed -E 's#</?string>##g'
    grep -oE "[\"']/[^\"']*\.m?js[\"']" "$1" | tr -d "\"'"
    grep -oE "(^|[= ])/[^\"' <>&;=]*\.m?js" "$1" | sed -E 's#^[= ]##'; } 2>/dev/null | sort -u
}
# Remember each service's program folder, with the service that runs it.
note_program() {
  local s n=0
  while IFS= read -r s; do
    [ -n "$s" ] || continue
    PROGRAMS+=("$(progdir "$s")|$1"); n=1
  done < <(scripts_of "$2")
  [ "$n" = 1 ] || line program "?" "$1 names no .js or .mjs program: read $2"
}

echo "# services"
if [ "$OS" = Darwin ]; then
  for d in "$HOME/Library/LaunchAgents" /Library/LaunchAgents /Library/LaunchDaemons; do
    for f in "$d"/*; do
      [ -e "$f" ] || continue
      b=$(basename "$f")
      [[ "$b" =~ $named ]] || continue
      line plist "$f" "$(launchctl print "gui/$(id -u)/${b%.plist}" >/dev/null 2>&1 && echo loaded || echo not loaded)"
      note_program "${b%.plist}" "$f"
    done
  done
else
  for d in "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user" /etc/systemd/system /etc/systemd/user /usr/lib/systemd/system /lib/systemd/system; do
    for f in "$d"/*; do
      [ -e "$f" ] || continue
      b=$(basename "$f")
      [[ "$b" =~ $named ]] || continue
      state=""
      case "$d" in */systemd/user) state=$(systemctl --user is-active "$b" 2>/dev/null) ;; *) state=$(systemctl is-active "$b" 2>/dev/null) ;; esac
      line unit "$f" "${state:-unknown}"
      note_program "$b" "$f"
    done
  done
  command -v loginctl >/dev/null 2>&1 && [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null)" = yes ] && line linger "$(id -un)" "services keep running after you sign out"
fi

echo "# program folders (what each service runs)"
seen=""
for e in ${PROGRAMS[@]+"${PROGRAMS[@]}"}; do
  d=${e%%|*}
  case "
$seen
" in *"
$d
"*) continue ;; esac
  seen="$seen
$d"
  by=$(for x in "${PROGRAMS[@]}"; do [ "${x%%|*}" = "$d" ] && printf '%s ' "${x#*|}"; done)
  if [ -L "$d" ]; then line program "$d" "-> $(readlink "$d"), run by ${by% }"
  elif [ -d "$d" ]; then line program "$d" "$(size "$d" | tr -d ' '), run by ${by% }"
  else line program "$d" "missing, run by ${by% }"; fi
done

echo "# commands"
for c in maison maison-helper buildmesh; do
  type -ap "$c" 2>/dev/null | sort -u | while read -r p; do
    if [ -L "$p" ]; then line command "$p" "-> $(readlink "$p")"; else line command "$p"; fi
  done
done

echo "# folders"
if [ "$OS" = Darwin ]; then
  for n in maison buildmesh; do folder "$HOME/Library/Application Support/$n"; folder "$HOME/Library/Caches/$n"; folder "$HOME/Library/Logs/$n"; done
  folder "$HOME/Library/Application Support/maison-versions"
  folder /Library/Maison
  folder /Applications/Maison.app
  folder "/Applications/Utilities/Remove Maison.app"
else
  for n in maison buildmesh; do folder "${XDG_DATA_HOME:-$HOME/.local/share}/$n"; folder "${XDG_CACHE_HOME:-$HOME/.cache}/$n"; done
  folder "$HOME/.local/share/maison-versions"
  folder /opt/maison
  folder /usr/share/maison
  folder /var/lib/maison
fi
for n in maison buildmesh; do folder "${XDG_CONFIG_HOME:-$HOME/.config}/$n"; done
folder "$HOME/.local/opt/maison"
for f in "$HOME/.local/opt"/maison-[0-9]*; do folder "$f"; done
for d in "$@"; do
  [ -d "$d" ] || { echo "(no folder $d)"; continue; }
  for f in "$d"/maison* "$d"/buildmesh*; do folder "$f"; done
done

echo "# accounts"
if [ "$OS" = Darwin ]; then
  dscl . -list /Users 2>/dev/null | grep -E '^(maison|_maison)' | while read -r u; do line account "$u"; done
  dscl . -list /Groups 2>/dev/null | grep -E '^(maison|_maison)' | while read -r g; do line group "$g"; done
else
  getent passwd 2>/dev/null | cut -d: -f1 | grep -E '^maison' | while read -r u; do line account "$u"; done
  getent group 2>/dev/null | cut -d: -f1 | grep -E '^maison' | while read -r g; do line group "$g"; done
fi
[ -e /etc/sudoers.d/maison ] && line sudoers /etc/sudoers.d/maison
exit 0
