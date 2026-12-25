# macOS apps from Swift packages

This page is for anyone who wants a Swift package's executable as a signed macOS app. After reading it you can build
the app on a Mac in the pool and get it back in a checked `.dmg`, with no machine named.

`maison apple-app .` builds the executable as a macOS `.app`, signs it, and puts it in a `.dmg` that is mounted and
checked. Each architecture goes to a Mac that proved it can build it. Full Xcode is not needed, but the Command Line
Tools are: install them with `xcode-select --install`.

```bash
maison apple-app . --out app                     # arm64 (the default), ad-hoc signed, in a .dmg
maison apple-app . --archs universal --out app   # arm64 and x86_64 in one app
maison apple-app . --archs arm64,x86_64 --version 1.2 --out app   # two thin apps
maison apple-app . --sign developer-id --identity "Example Ltd"   # signed with a Developer ID
```

Each architecture becomes `app/ARCH/NAME.app`. With `--format dmg`, the default, it is also put in
`app/ARCH/NAME-VERSION-ARCH.dmg`, which holds the app and a link to Applications. A universal app builds on one Mac that
builds both architectures. Two thin apps build in parallel when the pool has two Macs that can build them. A Developer
ID comes from the login keychain of the Mac that builds.

The command takes these options as well:

- `--package DIR`: the folder with Package.swift;
- `--product P`: the executable to build, when the package has several;
- `--name`: the app's name;
- `--bundle-id`: the bundle id, `local.maison.NAME` by default;
- `--version`: the app's version, 1.0 by default;
- `--format app`: the `.app` only, with no disk image;
- `--identity`: with `--sign developer-id`, which identity, by part of its name, when the keychain has several.

## What the probes prove

Maison's `apple` program ships with the worker. It drives the Mac's own `swift`, `lipo`, `codesign`, `hdiutil` and
`security`, and on every Mac worker it builds a tiny package:

| Capability | Counts once |
| --- | --- |
| `apple:arm64`, `apple:x86_64` | an app for that architecture was built, signed ad-hoc, its signature verified, and run where it is the Mac's own |
| `apple:universal` | both slices were built and joined with lipo, and the joined app checked |
| `apple:dmg` | a disk image with the app was made, verified, mounted read-only, and held the same signed app |
| `apple:developer-id` | the login keychain has a Developer ID Application identity. This is checked at each start, not cached. |

The worker keeps the build probes' results for a week. A Mac whose Command Line Tools can't build an architecture
says why. Recent Command Line Tools, with the macOS 27 SDK, ship Swift's libraries without x86_64. On such a Mac,
x86_64 and universal builds fail to link with "these Command Line Tools have no x86_64 Swift libraries", and the
Mac builds arm64 only.

## What each build checks

Every build checks these things before it counts:

- The executable's architectures, read with lipo, are the ones asked for.
- The signature verifies with `codesign --verify --deep --strict`.
- The disk image verifies, and mounted read-only it holds the same executable, still signed.

A Developer ID build uses the hardened runtime and a secure timestamp, as notarization wants. A compile error says
its file and line.

## Known limits

These are not done by `maison apple-app`:

- notarization and stapling, which need the owner's Apple Developer account and an app-specific password in a
  keychain profile;
- Xcode projects, because `xcodebuild` needs full Xcode;
- `.pkg` installers.
