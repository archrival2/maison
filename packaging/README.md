# Native packages

This page is for contributors who build Maison's packages or change `maison setup`. After reading it, you know what
a package contains, what it does at install, upgrade and removal, and which `maison setup` commands it calls.

Maison has four packages: an MSI for Windows, a `.pkg` inside a `.dmg` for macOS, and a `.deb` and an `.rpm` for
Linux. A plain tarball covers other systems. Developers who work from a git checkout run `maison setup`
from it instead (`docs/checkout.md`).

Two parts of the code meet here, and this page is the agreement between them:

* The release tree and `maison setup` (`scripts/release/` and the setup code in `packages/cli/`). They decide what
  a package installs and which steps it runs.
* The package builders in this folder (`linux/`, and later `msi/` and `macos/`). They put the tree on a machine and
  run those steps.

Both sides agree a change to this page before either commits it. Once a release ships, the `--json` keys and exit
codes of `maison setup` only gain new entries. Existing ones keep their meaning.

## Rules for every package

Every package follows these rules:

* A package compiles and builds nothing, at install, at upgrade or on first run. It runs no `npm install`, `tsc`,
  compiler, `csc` or `Add-Type`. It copies a prebuilt tree, checks the tree against `manifest.json`, and runs
  `maison setup` commands.
* A package installs files and leaves the configuration to `maison setup`. Package scripts run as root (deb, rpm
  and pkg) or as SYSTEM (the MSI's deferred actions), so they don't know which user the services belong to. The
  user runs `maison setup` to join a coordinator, choose folders and install the services. An unattended install
  passes an answers file that names the user.
* Removing a package keeps the data. Uninstall removes the services and the program files. Data and work folders
  go only when the user asks, with `--remove-data` or the MSI's checkbox, which is off by default. An upgrade
  keeps the configuration, keys and folders.
* A package contains Maison's own code and the npm libraries it's built from, and no third-party program. Node,
  git and the tools that plugins run (dotnet, Xcode, podman, ffmpeg)
  are prerequisites. The installer or `maison setup` finds each one. When one is missing, the installer or
  `maison setup` offers to install it, or stops and prints the command to run. Neither installs anything without
  asking.
* Every install needs git and a supported Node: 22.19.0 or newer, or 24.5.0 or newer on Node 24. Node 23 isn't
  supported. The install commands offered are winget (`OpenJS.NodeJS.LTS`,
  `Git.Git`), Homebrew (`node`, `git`), apt or dnf, and NodeSource for distributions whose own Node
  is older.
* A build from the version's tag is a release, and any other is a test build, whose name says so. Neither is signed yet,
  and the documentation describes the warning each OS shows for an unsigned package. Signed packages need the owner's Developer ID and Authenticode
  certificates.

## The release tree

The release tree is plain JavaScript, run by the Node installed on the machine. One tree serves every OS and
architecture. SQLite is Node's built-in `node:sqlite`, so the tree has no native module.

The tree has this layout:

```
maison-<version>/
  bin/maison        sh launcher: runs lib/maison.mjs with $MAISON_NODE, else node on PATH
  bin/maison.cmd    the same launcher for Windows
  lib/maison.mjs    dispatcher: "maison coordinator|worker|helper ARGS", else the CLI
  lib/coordinator.mjs, lib/worker.mjs, lib/helper.mjs
                    what services run: each starts its program from lib/programs, or from the
                    version an update put in place (lib/hand-over.mjs)
  lib/programs/     one bundle per program, with its npm packages' notices at the end
  lib/worker/*.js   programs the worker starts as separate processes
  share/static/, share/setup/, share/plugins/, share/gnome-shell/, share/eval/summaries/
  share/changes.json what changed, for an update
  manifest.json     name, version, commit, tag, builtAt, nodeMin, node, targets,
                    testBuild, and files (the SHA-256 of every file)
  LICENSE, THIRD-PARTY.md
```

To build it, run `npm ci && npm run build`, then `node scripts/release/build.mjs [--out DIR]`. `DIR` defaults to
`release/` in the checkout, which git ignores. The build writes the tree as `DIR/maison-<version>/`, and the same
tree as `DIR/maison-<version>.tar.gz` and `DIR/maison-<version>.zip`. Each archive has one top folder,
`maison-<version>/`, and a `.sha256` file beside it. `node scripts/release/index.mjs DIR` then writes `SHA256SUMS`
and `release.json`. A release is about 1.7 MB.

The tree relies on the machine's Node in these ways:

* Certificate pinning uses `tls.setDefaultCACertificates`. That function exists from Node 22.19.0 and 24.5.0, and
  never existed in Node 23. `nodeSupported()` in `packages/shared/src/node-check.ts` holds the rule.
* The launchers run `$MAISON_NODE` if it's set, and otherwise `node` on PATH.
* Services run `<node> <root>/lib/<program>.mjs run`, with the absolute path of the Node that `maison setup service`
  found. That path is in the scheduled task's command on Windows, in launchd's `ProgramArguments[0]`, or in
  systemd's `ExecStart`. Nothing else records it.
* Every bundle checks its Node first. On an unsupported Node it exits 1 with "maison: needs Node 22.19.0 or newer
  (on Node 24, 24.5.0 or newer; not Node 23); this is Node X (path)."
* After Node moves or is replaced, run `maison setup service` again. The command finds Node again and rewrites the
  services.
* `<node> lib/<program>.mjs --version` prints "maison-<program> <version> (<commit>), node <version>".

The bundles find everything else relative to their own folder, so the tree works in any location. Each package
puts the tree and the `maison` command in these places:

| Package | Program files | `maison` on PATH |
|---|---|---|
| MSI | `C:\Program Files\Maison` | the system PATH gets `C:\Program Files\Maison\bin` |
| pkg | `/Library/Maison` | `/usr/local/bin/maison`, a link to `/Library/Maison/bin/maison` |
| deb, rpm | `/opt/maison` | `/usr/bin/maison`, a link to `/opt/maison/bin/maison` |
| tarball | your choice | your choice |

Before a package installs anything, it checks the SHA-256 of every file against `manifest.json`. A package with a
changed or missing file refuses to install. Maison has no OS minimum of its own: it runs wherever a supported Node
runs. `maison setup` and the installers' prerequisite step check the Node version.

## Versions

The version in the root `package.json` follows semantic versioning, starting at 0.3.0, the first release with
packages. The older `step-*` tags stay as labels on commits. A git checkout can't be upgraded to a package in
place. To move a machine from a checkout install to a package, back up the coordinator with `maison-coordinator
backup`, remove its services with `bin/maison setup uninstall --role ROLE` (the data
stays), then install the package and run `maison setup`.

Each package type writes the version its own way:

* A deb or rpm release has the version as it is, for example `0.2.0`. A test build adds `~test`, the build time
  and the commit: `0.2.0~test202612181430.bcdb448`. Both dpkg and rpm sort `~` before anything else, so a test build
  comes after 0.1.0 and before 0.2.0, and test builds sort by build time.
* An MSI's ProductVersion is numeric. Windows Installer compares only the first three fields (at most
  255.255.65535) and allows no suffix. A release MSI has the release version, `0.2.0`, and the release UpgradeCode.
  A test MSI has its own UpgradeCode, and its third field is the number of hours since 2026-01-01 UTC, for example
  `0.2.8438`. Test MSIs upgrade each other in build order, and a release MSI removes any test MSI.

`packaging/linux/tree.mjs` (`debVersion`, `msiVersion`) holds both rules. `test/state/packaging-deb.test.mjs` checks
the order with dpkg and rpm on the workers that have them.

## The `maison setup` commands

`maison setup` with no argument asks where to run and then opens in the browser or the terminal. `maison setup
--browser` opens the browser without asking and needs no terminal: Maison in the Start menu and Maison.app run it, and
opening either again goes back to the same page. Each step is also a command that asks nothing.

On Windows, adding and removing services needs an administrator. `maison setup` runs as the user and asks Windows once,
when it gets there: it starts itself as administrator with `Start-Process -Verb RunAs` and sends that process its work
over a named pipe. Both sides prove that they know a secret made for that one run
([setup-admin.ts](../packages/cli/src/setup-admin.ts)).

| Step | Command |
|---|---|
| Prerequisites | `maison setup prereqs [--install] [--yes] [--json]` |
| Find a coordinator | `maison setup discover [--json]` |
| Check its certificate | `maison setup trust --url URL [--accept FINGERPRINT] [--json]` |
| Join it | `maison setup join --url URL (--code CODE \| --approval [--timeout S]) [--name NAME] [--json]` |
| Choose folders | `maison setup folders [--data DIR] [--work DIR] [--json]` |
| Install the services | `maison setup service --role worker\|coordinator\|both [--user current\|NAME] [--with-password \| --run-as-system] [--port N] [--start] [--json]` |
| Show what's set up | `maison setup status [--all-users] [--json]` |
| Remove the services | `maison setup uninstall --role worker\|coordinator\|both [--remove-data] [--yes] [--json]` |
| Run unattended | `maison setup --answers FILE.json` |

The commands behave like this:

* `prereqs` lists Node and git, each as found or missing, with the command that installs it. With `--install`, it runs those commands after you confirm, or at once with `--yes`.
* `discover` searches the network for 5 seconds.
* `service` can run again on a machine that has the services. It updates them and says so. `--role both` installs
  a coordinator and a local worker with its own key. If a service doesn't come online, the command exits 1 and
  prints the end of the service's log.
* `status --all-users`, run as root, looks in every user's systemd user units and launchd agents for `maison-*`
  services. It prints a list of `{user, role, unit, active}`. The Linux packages use this list.
* A coordinator install ends by printing the one-time setup link.
* `maison setup claude`, `codex`, `copilot` and `opencode` keep their own meaning: they point a coding agent at
  Maison.

The answers file is a JSON object. Its keys are the flags in camelCase: `role`, `url`, `joinCode`, `approval`,
`timeout`, `name`, `fingerprint`, `data`, `work`, `user`, `password`, `runAsSystem`, `port`, `start`, `removeData`,
`installPrereqs` and `yes`. An unknown key or a value of the wrong type exits 2. A Windows password is accepted only
in this file or at a prompt, never as a flag. The MSI's `MAISON_*` properties map to these keys one to one, so
`MAISON_JOIN_CODE` becomes `joinCode`.

Every command uses the same exit codes:

| Code | Meaning |
|---|---|
| 0 | done |
| 1 | failed, with a message |
| 2 | a usage error |
| 3 | still waiting for approval when `join --approval` timed out |

## The tarball

The tarball is the release tree as an archive: `maison-<version>.tar.gz`, or `maison-<version>.zip` for Windows. It
works on any system with a supported Node and git, and later channels such as Homebrew, npm, winget and the AUR
build on it. For that reason its layout and its manifest are stable:

* The paths listed under "The release tree" keep their names and meaning from 0.3.0 on. New files can appear, and
  a removed or renamed path needs a new major version.
* The `manifest.json` fields listed there keep their names and types. New fields can appear. `files` always lists
  every file in the tree with its SHA-256, and never lists `manifest.json` itself.
* Each archive has one top folder, `maison-<version>/`, and a `.sha256` file beside it in the form
  `<hex>  <file name>`, which `sha256sum -c` reads.
* Every entry in the `.tar.gz` is owned by user 0 and group 0, so unpacking it as root doesn't give the files to
  another account.

To install from the tarball on macOS or Linux, run these commands as the user the services will run as. The first
command checks the download. Older macOS versions have no `sha256sum`, but every macOS has
`shasum`, so on macOS use `shasum -a 256 -c` instead.

```
sha256sum -c maison-0.3.0.tar.gz.sha256
mkdir -p ~/.local/opt/maison ~/.local/bin
tar -xzf maison-0.3.0.tar.gz -C ~/.local/opt/maison
ln -sfn ~/.local/opt/maison/current/bin/maison ~/.local/bin/maison
~/.local/opt/maison/maison-0.3.0/bin/maison setup
```

`maison setup service` makes a link named `current` beside the version folder, pointing at it, and the services run
through that link. After that, `maison update` moves a machine to another release. It unpacks the release beside the
others, moves the link and restarts the services, so no service is rewritten.
[Updating](../docs/updating.md#update-one-machine-with-maison-update) has the details. Each version stays in its own
`maison-<version>-<commit>` folder, and the update keeps the three newest.

To remove Maison, run `maison setup uninstall`, then delete the `~/.local/opt/maison` folder and the
`~/.local/bin/maison` link. The data folder stays.

On Windows, unpack the zip to `%LOCALAPPDATA%\Programs\Maison` and run `maison-0.3.0\bin\maison setup` there. The
link is a directory junction, which needs no administrator. Add `%LOCALAPPDATA%\Programs\Maison\current\bin` to
your PATH. When the services run as your account, `maison setup service` also gives that account the right to start
and stop them, so `maison update` restarts them without an administrator.

## The Linux deb and rpm

Two builders make the Linux packages from a release tree. Each takes `--out DIR` and `--depends-node`:

* `node packaging/linux/build-deb.mjs <release tree>` needs `dpkg-deb` and writes `maison_<version>_all.deb`.
* `node packaging/linux/build-rpm.mjs <release tree>` needs `rpmbuild` and writes
  `maison-<version>-1.noarch.rpm`. The rpm has the same files, and its `%post` and `%preun` scripts run the deb's
  `postinst` and `prerm`.

Two scripts test the packages on a clean Ubuntu 22.04 root under bubblewrap, with no sudo. `clean-deb.sh` installs
the deb with apt on a root without Node or git, adds Node, then upgrades, removes and purges it. `clean-rpm.sh`
installs the rpm tools in such a root, builds two rpms, checks rpm's version order, then installs, upgrades and
erases. Neither root has systemd, so restarting and removing a user's running services is tested on a VM.

The packages have these dependencies (the rpm has `Requires` where the deb has `Depends`):

* `Depends: git`.
* `Recommends: nodejs (>= 22.19)` in the general build. The package then installs on a distribution whose own Node
  is older, and `maison setup prereqs` explains how to get a supported one. NodeSource's package is also named
  `nodejs`, so it satisfies the same relation.
* `Recommends: bubblewrap`, the sandbox that jobs from repositories nobody has trusted yet run in.
* `Recommends: libnss3-tools` (`nss-tools` in the rpm), whose `certutil` lets setup add the pool's certificate to Chrome
  and Firefox.
* `--depends-node` makes it `Depends: nodejs (>= 22.19)`, for a distribution whose own Node is new enough.
* dpkg and rpm can't exclude Node 23, so the programs refuse it when they start.

At install, `postinst` checks every file against the manifest. It then says whether Node or git is missing, and
tells the user to run `maison setup`. It asks nothing. The services are systemd user units that belong to the user
who runs `maison setup`.

At upgrade, `postinst` restarts every running Maison unit that `maison setup status --all-users` lists.

At removal, `prerm` runs `maison setup uninstall` as each user who has Maison services. The data stays, and
`apt purge` doesn't remove the data folders either.

## The Windows MSI

The MSI is built with WiX Toolset v7 (7.0.1), which comes from NuGet as the project's SDK. Its parts are in
`packaging/windows`:

* `maison.wixproj` is the project. It installs the release tree in `C:\Program Files\Maison`.
* `Package.wxs` holds the package, its sequences, the PATH entry and the Start menu's Maison.
* `ui/` is the installer's window, in C# with WPF. Windows Installer loads it from inside the MSI (an embedded UI).
  `Window.cs` is what it shows, `Wizard.cs` does the work, and `Art.cs` has the logo.
* `Ui.wxs` holds plain dialogs, for when the window can't open: WiX's standard ones, plus a prerequisites dialog and a
  remove dialog. `msiexec /i maison.msi MAISON_PLAIN_DIALOGS=1` shows them.
* `launcher/` is `Maison.exe`, which the Start menu and the installer's last page start. It runs `maison setup
  --browser` without a console window.
* `actions/` holds the custom actions. They, the window and the launcher are C# on .NET Framework 4.7.2, which Windows
  has; the first two use WiX's DTF. `shared/Prereqs.cs`, which finds and installs the prerequisites, is in all three, and
  `shared/Changes.cs`, which reads versions and changes, is in the first two.
* `build-msi.mjs` builds it, and the tray app from `indicators/windows`, which goes in Maison's `indicator` folder.
* `inspect-msi.ps1` prints an MSI's tables without installing it.

To build, on Windows with the .NET SDK 10 or newer:

```
npm run build
node scripts/release/build.mjs --out rel
node packaging/windows/build-msi.mjs rel\maison-0.3.0 --out msi
```

To see the window's pages without installing anything, draw them to PNG files. This works over SSH too:

```
dotnet run --project packaging\windows\ui\preview\Preview.csproj -c Release -- pages
```

The build writes `msi\maison-0.3.0-test.8451.msi` (a test build) and a `.sha256` beside it. The Node rule in the MSI comes
from `packages/shared`'s node-check, like the deb's and the pkg's.

**The WiX EULA and the fee.** WiX v7 won't build until its EULA, the Open Source Maintenance Fee EULA (id `wix7`), is
accepted. The project's owner accepted it for this project on 2026-12-19. `<AcceptEula>wix7</AcceptEula>` in the
project files records that, so a build in a service account needs no acceptance of its own. Anyone else who builds
the MSI reads the EULA at https://wixtoolset.org/osmf/ and accepts it for themselves. The EULA asks projects that
earn money from WiX to pay the maintenance fee. Maison earns nothing, so it pays no fee. That changes if Maison ever
has revenue. `.config/dotnet-tools.json` pins the `wix` command-line tool to the same version, for `dotnet wix`
commands run by hand.

**Prerequisites.** Before its launch condition, the MSI looks for:

* node.exe, in the registry at `HKLM\SOFTWARE\Node.js`, then on PATH (the machine's, the user's and WinGet's links),
  checked against the Node rule;
* git, in the registry at `HKLM\SOFTWARE\GitForWindows`, then on PATH.

When one is missing, the window names it and says what it's for. Its button then installs the missing programs with
winget, one after another, before Maison itself; the page says that continuing accepts their terms. Without winget, the
page has each program's download page and a "Check again" button. The plain dialogs do the same with buttons of their
own, and show the winget commands without `--accept` flags, so that running one by hand shows winget's agreement prompts.

A quiet install (`msiexec /qn`) stops before changing anything and logs the same lines, unless
`MAISON_INSTALL_PREREQS=1` lets it run winget first, with the same agreements accepted. Without winget it names what
is still missing and says that winget comes with App Installer from the Microsoft Store.

**Installing.** The MSI installs the tree and the PATH entry (`C:\Program Files\Maison\bin`) and checks every file
against `manifest.json`. The window's last page asks whether to set Maison up in the browser or in the terminal, and
starts it as the user who opened the installer, without administrator rights. For an unattended install, the MSI writes its public properties to an answers file that only
SYSTEM and Administrators can read. Then it runs `maison setup --answers FILE --no-input` in a deferred action. A
non-zero exit fails the install, and the last lines of the command's output go in the message. The properties are
`MAISON_ROLE`, `MAISON_URL`, `MAISON_JOIN_CODE`, `MAISON_DATA`, `MAISON_WORK`, `MAISON_FINGERPRINT`, `MAISON_PORT`,
`MAISON_RUN_AS_SYSTEM` and `MAISON_ANSWERS`. `MAISON_ANSWERS` names an answers file and is the only way to give a
service user's password. `MAISON_RUN_AS_SYSTEM` and `MAISON_ANSWERS` are refused unless an administrator's terminal
started the installer. The join code is hidden in the MSI's log.

The deferred actions run as SYSTEM. So they do what a scheduled task says only when an administrator made it, and run a
Node only when administrators alone can change it, or when an administrator started the installer. Without such a Node
an unattended install stops, and a removal deletes the tasks and leaves the data folder.

Maison runs from a scheduled task for each role, `maison-<role>`, which needs no password and no service wrapper.
`packages/shared/src/windows-task.ts` is the program the task runs: it starts the worker or the coordinator, starts it
again when it ends, and stops it in order. The task starts with the PC, and every minute, which does nothing while it
runs. `maison setup service` replaces the service of an earlier version by the task.

**Upgrading and removing.** An upgrade is a Windows Installer major upgrade. Before the files change, the MSI turns
off and stops the scheduled tasks, or the services of an earlier version, and notes which ones. After the files are
checked, or when the upgrade fails, it starts them again. The old version's removal doesn't remove the services during an upgrade.
Any user of the PC may start a repair, so a repair takes no answers and runs no Node as SYSTEM.
Opening the same MSI again offers to repair Maison or remove it, with a "Also delete data" box, off by default.
Settings, Apps removes Maison without a window and keeps the data. At removal, the MSI runs
`maison setup uninstall --role both --yes`, and adds `--remove-data` only when that box is ticked
(`MAISON_REMOVE_DATA=1`). A test MSI has its own UpgradeCode, and a release MSI removes any test MSI.

**What has been tested.** On Windows 11 PCs, without installing Maison:

* the build, and the tables, read with `inspect-msi.ps1`;
* an administrative extract, which runs no custom action, with every file matching the manifest;
* a quiet install without the prerequisites, which stops at the launch condition and installs nothing, and the same with
  `MAISON_INSTALL_PREREQS=1` on a PC without winget, which says winget is missing;
* the window, driven through Windows' accessibility interface with a copy of the MSI whose launch condition is never
  true: Cancel, Install with the error page after it, Windows' question about administrator rights, and the plain
  dialogs.

A real install, upgrade and removal wait for a clean Windows VM.

## The macOS pkg

The pkg is built by `node packaging/macos/build-pkg.mjs <release tree> [--out DIR] [--no-dmg]` on macOS, with
pkgbuild, productbuild and hdiutil, which every Mac has, and Swift for the menu-bar app (`xcode-select --install`). With
`--indicator APP` it takes a built menu-bar app instead. It writes `maison-<version>.pkg` and a dmg holding it, each
with a `.sha256` file. The pkg is unsigned, so macOS stops the first try to open it: allow it in System
Settings, Privacy & Security.

The pkg installs five things:

* the release tree in `/Library/Maison`, with a `sha256sums` list beside it;
* `Maison Indicator.app` in the same folder, which runs for a user who turned it on;
* the link `/usr/local/bin/maison`;
* Maison in Applications, which runs `maison setup --browser`: setup, or the dashboard once the Mac is set up;
* Remove Maison in Applications, Utilities.

The two apps are shell scripts in bundles (`packaging/macos/app/`), with nothing compiled. The installer's pages are in
`packaging/macos/resources/`. After an install by hand, `postinstall` opens Maison for the user at the screen. It doesn't
do so for `sudo installer`, for an install with an answers file, or when Maison's services were running already.

The installer's check stops the install when Node or git is missing, and shows the Homebrew and nodejs.org
commands. It looks where Homebrew, nodejs.org, nvm, Volta, fnm, asdf, mise and Apple's command line tools put them.
A pkg can't run Homebrew as the user, so it doesn't install them.

The two scripts work like this:

* `preinstall` deletes the previous version's files in `/Library/Maison`, so files a newer version dropped don't
  stay. Each user's settings and data are in their home folder, so they aren't touched.
* `postinstall` checks every file against the manifest and fails the install if one differs. It then finds a Node
  where the installer's check looked, including the version managers of the user logged in at the screen (or of
  `SUDO_USER` when no one is, as with `sudo installer` over ssh), and
  restarts each user's running Maison services, so an upgrade takes effect. What it prints goes to
  `/var/log/install.log`.

For an unattended install, put an answers file at `/Library/Maison/setup-answers.json` before installing.
`postinstall` runs `maison setup --answers` as the user the file's `user` key names, or as the user logged in at the
screen (or `SUDO_USER`) when the key is missing or `current`, because launchd agents belong to a user. The answers file can hold a
join code, so `postinstall` first makes it readable only by root. It deletes the file once setup has used it. When
setup can't run, because no Node was found, the file isn't valid JSON or there's no user to run as, the file stays
for a reinstall, still readable only by root, and `install.log` says so.

The pkg's identifier is `io.github.archrival2.maison.pkg`, from the owner's GitHub name, since Maison has no domain
of its own. The launchd agents use the same prefix: `io.github.archrival2.maison.<role>`. A test build's identifier
is `io.github.archrival2.maison.pkg.test`, and its version adds the build time as a fourth field,
`0.2.0.202612181430`, so test builds upgrade each other in build order. A release pkg forgets any test build's
receipt, as a release MSI removes test MSIs.

`postinstall` also moves an older install's agents, labelled `com.maison.<role>`: it gives each one the new
label, keeps every other setting, and loads it again.

To remove Maison, open Remove Maison. It runs `maison setup uninstall --role both`, stops if another user still has Maison
services, and then deletes the program files and the receipts, with the password that macOS asks for. Data folders stay.
`maison setup uninstall --role both --remove-data` deletes yours.

`test/state/packaging-pkg.test.mjs` takes a built pkg apart on a Mac. It checks the files and their owners, runs the
installer's check against stand-in file lists, and runs both scripts against a stand-in volume, so nothing is
installed. A real install, upgrade and removal is tested on a clean Mac.

## The installers' look

The logo's originals are in `brand/`, and `brand/guide.html` says how to use them. `node packaging/art/make.mjs` makes
the icons, the pkg's background, the Windows window's logo and the pages' copies from them. It needs rsvg-convert. The
results are in git, so a build doesn't run it.

## Updates

A package install updates by installing a newer package, and a tarball install with `maison update`.
A git checkout is updated with git (`docs/checkout.md`). Workers
report their commit either way, so `maison workers` still marks a worker whose commit differs from the coordinator's
as out of date.

Every package says which version it replaces and what is new. Two files hold that:

* `share/changes.json` in the release tree lists the changelog's entries: the first sentence of each, with the day it
  was written or last changed, from git (`scripts/release/changes.mjs`). So write that sentence for the people who
  update.
* `previous.json` beside `manifest.json` is the manifest of the version that was replaced. The deb's `preinst` (the rpm's
  `%pre`), the pkg's `preinstall` and the MSI's `CheckManifest` action keep it.

`maison setup` and `maison version --changes` list the entries that are newer than the replaced build. The MSI's window
does the same before the install, from the properties `MAISON_BUILD` and `MAISON_CHANGES`.
