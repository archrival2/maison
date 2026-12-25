# Maison indicator for GNOME Shell

Plain JavaScript (GNOME 45+ ES modules), no build step. Behaviour: `docs/indicators.md`; its rules are in
`model.js`, which Maison's tests also run.

To try a checkout's copy as this user (in a test run, enable it, try it, then disable it):

```
maison indicator setup                       # writes ~/.config/maison-indicator/connection.json
cp -r maison-indicator@maison ~/.local/share/gnome-shell/extensions/
gnome-extensions enable maison-indicator@maison   # on Wayland, log out and in once first so the shell sees it
gnome-extensions disable maison-indicator@maison
```

Logs: `journalctl --user -f -o cat /usr/bin/gnome-shell | grep -i maison`.
