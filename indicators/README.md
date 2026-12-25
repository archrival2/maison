# Desktop indicators

Behaviour shared by all three: `docs/indicators.md`. The rules live in `gnome/maison-indicator@maison/model.js`
(tested by `test/state/indicator-model.test.mjs`); the macOS and Windows apps port them and check the same cases
(`MaisonIndicator --selftest`, run by both build scripts).

| Folder | What | Build (as a Maison job, never on a user's machine) |
|---|---|---|
| `gnome/` | GNOME Shell 45+ extension | none |
| `macos/` | SwiftUI menu-bar app, macOS 14+ | `maison run . --worker <a Mac> --type shell --action run --command "bash indicators/macos/build.sh" --artifacts "indicators/macos/dist/*.zip"` |
| `windows/` | .NET 10 tray app | `maison run . --worker <Windows> --type shell --action run --command "powershell -NoProfile -ExecutionPolicy Bypass -File indicators/windows/build.ps1" --artifacts "indicators/windows/dist/*.zip"` |

A release for updating takes both apps from their `dist` folders (`scripts/release/build.mjs --indicators`, see
`docs/releases.md`). The installers bring all three, and `maison indicator on` starts the one for this OS. To run a
build of your own, write its `connection.json` with `maison indicator setup` first. For checks,
`MAISON_INDICATOR_DEV=1` makes the apps read commands on stdin (`state`, `cancel ID`, `mode M`, `quit`) that run the
same code as their menus.
The apps aren't signed yet. The icons in `gnome/maison-indicator@maison/icons` are made by `packaging/art/make.mjs`, and
the macOS app uses the same files.
