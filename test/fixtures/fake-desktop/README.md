A stand-in desktop for the 7e desktop screenshot tests: no window is shown and no screen is read.

- `app/` is the "program" sent with a job (`app` on macOS and Linux, `app.cmd` on Windows; both start `app.mjs`).
  It "shows its window" by writing `window-<pid>.json` (what it draws, read from `look.json` beside it) into
  `FAKE_DESKTOP_DIR`, then waits to be stopped.
- `capture.mjs` takes the helper's place for the picture (`MAISON_HELPER_CAPTURE`): it waits for the window file
  of the process id it is given and writes a PNG of it. `FAKE_DESKTOP_ID` adds a machine's own touch when `look.json`
  has a `patch` for it; `FAKE_DESKTOP_DENIED` makes it fail as a desktop that doesn't allow pictures would, and with `check` it only says whether pictures can be taken.
- `desk.mjs` is the desktop for an app that stays open (`MAISON_HELPER_DESK`): one window for as long as the app runs.
  `state.json` in `FAKE_DESKTOP_DIR` says what else is there: `idleSec`, `locked`, `cover`, `title`.
