# Releases

This page is for someone who builds, tests or ships a Maison release, or who wants to know what an install contains.
After reading it you can build a release, check it on each OS and finish an install with `maison setup`.

A release is Maison's own code and its npm libraries, bundled: one folder, the same for every OS and architecture.
It contains no third-party program:

- Node and git are prerequisites. Node 24 (the current LTS) is recommended. Maison needs Node 22.19 or newer,
  or 24.5 or newer on Node 24 (Node 23 is not supported): node:sqlite without a flag (22.13) and
  `tls.setDefaultCACertificates`, which trusting a pinned coordinator needs (22.19 and 24.5). On 22, node:sqlite's
  experimental notice is the one warning Maison drops.
  The machine already has them, or the installer or `maison setup` offers to install them. They are never bundled.
- The same goes for every tool a plugin drives.

Nothing is compiled at install, upgrade or first run. A release has no native module: the coordinator's database is
Node's own SQLite (`node:sqlite`).

The native packages (MSI, pkg, deb, rpm: `packaging/`) wrap this folder. The archive works on its own too.

## What is in one

```
maison-<version>/
  bin/maison                 launcher (sh): $MAISON_NODE, or node on PATH, runs lib/maison.mjs
  bin/maison.cmd             the same for Windows
  lib/maison.mjs             maison coordinator|worker|helper ARGS runs that program;
                             anything else is the CLI
  lib/coordinator.mjs        what services run: <node> lib/worker.mjs run. Each starts
  lib/worker.mjs             its program from here, or from the version an update put
  lib/helper.mjs             in place (lib/hand-over.mjs)
  lib/programs/*.mjs         cli, coordinator, worker and helper: one file each, with the
                             npm libraries it uses and their notices at its end
  lib/worker/*.js            programs the worker starts on their own:
                             apple, oci, imgdiff, agent-run
  share/static/              the dashboard
  share/gnome-shell/         the indicator for GNOME
  Maison Indicator.app/      the one for macOS and
  indicator/                 the one for Windows, in a release for updating (--indicators)
  share/plugins/             built-in tools and plugins
  share/eval/summaries/
  manifest.json              version, commit, nodeMin, targets ["any"], every file's SHA-256
  LICENSE, THIRD-PARTY.md
```

Upgrading an existing install needs no data step: the database file is the same SQLite file, now opened by Node's
own SQLite. `scripts/db-upgrade-check.mjs` checks a real database: a backup (`maison coordinator backup`),
or a copy of a `maison.db.vNN.bak` the coordinator kept before a migration.

Every program checks its Node first. A Node can be too old when, for example, someone changed it under a service.
Then the program stops and says so, with the Node's version and path:

```
maison: needs Node 22.19.0 or newer (on Node 24, 24.5.0 or newer; not Node 23); this is Node 20.11.1
(/usr/bin/node). Install a current Node (24 recommended: nodejs.org, or your package manager; maison
setup prereqs lists the command) and run it again.
```

`maison coordinator --version`, `maison worker --version` and `maison helper --version` print the program, version,
commit and Node version.

The files are found from the bundle's own location (`lib/..`), so the folder can live anywhere. `bin/maison` can be
linked onto PATH.

## Building

```sh
npm ci && npm run build
# release/maison-<version>/, its .tar.gz and .zip, each with a .sha256
node scripts/release/build.mjs [--out release]
# SHA256SUMS and release.json
node scripts/release/index.mjs release
```

A release that machines update from also needs the [indicators](indicators.md) for macOS and Windows. Those two are
native apps, so build each on its own OS, from the same commit, and bring them back. Then build with `--indicators`:

```sh
maison run . --os macos --type shell --action run --command "bash indicators/macos/build.sh" \
  --artifacts "indicators/macos/dist/**"
maison run . --os windows --type shell --action run --artifacts "indicators/windows/dist/**" \
  --command "powershell -NoProfile -ExecutionPolicy Bypass -File indicators/windows/build.ps1"
# for each of the two jobs: into indicators/macos/dist and indicators/windows/dist
maison artifacts <job> -o .
node scripts/release/build.mjs --indicators
```

The installers bring their own, so they are made from a release without `--indicators`.

A build from the version's own tag, such as `v0.3.0`, with nothing changed is a release. Any other build is a test
build: its installers say so in their names, and a release's installer replaces them.

The build bundles each program with esbuild and appends the notices of the packages each bundle took in. It copies
the files the programs read and writes the manifest. The output is the same on every OS, so building on one machine
is enough. Test it on each machine as a Maison job:

```sh
maison run . --worker <machine> --type shell \
  --command "npm ci && npm run build && node scripts/release/build.mjs \
    && node scripts/release/smoke.mjs release/maison-<version> --clean-path" \
  --artifacts 'release/*.tar.gz' --artifacts 'release/*.zip' \
  --artifacts 'release/*.sha256' --artifacts 'release/*/manifest.json'
```

## Building on GitHub

The `release` workflow (`.github/workflows/release.yml`) builds everything on GitHub's machines. It starts only by hand:

```sh
gh workflow run release.yml --ref v0.3.0
```

It builds the `.tar.gz` and `.zip`, the deb, the rpm, the pkg, the dmg and the MSI. It doesn't run the tests: run them
on your own machines first ([the release checklist](RUNBOOK.md#the-release-checklist)). Started on a version's tag, it
puts them in a draft release with `SHA256SUMS` and `release.json`. Only people who can edit the repository see a
draft, until one of them publishes it. Before you run the workflow again for the same tag, delete the first draft.

Started on a branch, it makes test builds. They stay with the run for download, and it makes no release.

In a public repository, each file also gets a signed record of the run that built it. [Install
Maison](install.md#check-a-download) says how to check a download. The installers themselves aren't signed, so Windows
and macOS warn before opening them.

## Testing

`scripts/release/smoke.mjs` runs a release on the machine it is on, with that machine's Node:

```sh
node scripts/release/smoke.mjs <release> [--clean-path] [--keep]
```

It checks:

- every program, and the launcher, start;
- a coordinator sets itself up with keys and HTTPS (its certificates are made in-process: no openssl needed);
- the CLI pins the coordinator;
- a worker joins with a join code and comes online;
- a job runs.

All the while it watches every process the release starts. A compiler, a linker or a package build fails the run;
a tool's version query is a probe and is listed. One compiler is allowed: `csc.exe`, which is part of Windows and
which PowerShell runs for a moment when the worker starts. `--clean-path` gives everything it starts only the system's
folders, Node's and git's on PATH.

`scripts/release/clean-linux.sh <release> [22.04|20.04] [--node VERSION] [--no-git]` runs the same check in a clean
Linux:

- The root is Ubuntu's minimal root filesystem under bubblewrap, with its own namespaces and nothing from the host:
  no Node, compilers, openssl or git.
- The prerequisites are installed the way a user would: git with apt, and Node from nodejs.org's tarball. By default
  that Node is 22.19.0, the oldest the release supports.

## Finish an install with maison setup

A package or an unpacked archive only puts the files in place. You finish the install by running `maison setup`.
With no step, `maison setup` asks its questions in the browser, or in the terminal with `--terminal`. Both run the same
flow (`packages/cli/src/setup-flow.ts`):

1. It checks the prerequisites and offers to install a missing one.
2. It looks for a pool on the network, and offers to join that one or to start one here.
3. It asks which disk to keep Maison's files on.
4. To join, it shows a code. The owner approves the machine on the dashboard, which shows the same code.
5. It has this user's browsers trust the pool's certificate, then installs the services and starts them.

Each step is also a command of its own, and `maison setup --answers FILE` runs the steps without questions.
`packaging/README.md` defines the steps, the answers file's keys, the `--json` output and the exit codes.

```sh
maison setup prereqs --install
maison setup join --url https://mac-mini:7878 --code 4KQ7-PX2M
maison setup service --role worker --start
maison setup status
```

Setup doesn't install a prerequisite unless you say yes. With `--install`, setup runs each prerequisite's own
installer (winget, Homebrew, apt or dnf) after you agree. Setup shows NodeSource's repository script and never runs it.

Setup writes these services:

- macOS: the launchd agent `io.github.archrival2.maison.<role>`;
- Linux: the systemd user unit `maison-<role>.service`;
- Windows: the scheduled task `maison-<role>`.

A package, a tarball and a git checkout have the same services, so setup finds those of any of them. On Windows, setup
replaces the service that an earlier version made by the task. Each
service runs the Node that ran setup, by its full path.

Older installs, up to early 0.2.0 builds, label the macOS agents `com.maison.<role>`, a domain Maison doesn't own.
`maison setup service` and the pkg move them to the new label and keep their settings and data. `maison setup status`
and `maison setup uninstall` still find the old labels for one release.

The Windows task runs as the user without their password. With `--with-password`, or a password in the answers file,
[shared folders and saved sign-ins](install-reference.md#windows-notes) work too. Setup never takes the password from
the command line, and doesn't show it. Windows keeps it, so delete the answers file after setup. On a terminal, setup
offers to delete it.

On Linux, a user unit runs while its user is logged out only if lingering is on. Setup prints the command for that,
`sudo loginctl enable-linger USER`, and doesn't run it.

Setup asks before it changes another program's config. `maison setup AGENT` shows the file and the lines it would
change, then asks. `--dry-run` shows the change and stops, and `--yes` makes the change without asking. Without a
terminal, or with `--no-input`, setup asks nothing: a step that needs an answer stops with exit code 2 and names the
option to pass.
