# Updating and rolling back

This page is for whoever looks after a Maison pool. After reading it, you can move each machine to a new version,
and back to the previous one when a version doesn't work.

A pool that was installed with the installers or from the tarball updates from the dashboard: one button, and every
machine gets the new version, one after another. The other ways are for a single machine, or for a pool that runs from
a git checkout:

- `maison update` updates the machine you run it on.
- A newer installer does too.
- A git checkout is updated [with git](checkout.md#update-a-checkout).

## Update every machine from the dashboard

Every hour, the pool looks at Maison's releases on GitHub. When there is a new one, the dashboard says so. The line
opens Settings, Updates, which shows what is new and where each machine stands. "Check for updates" on that page looks
at once.

Choose "Update all machines", and the pool does the rest. It downloads the release first, unless the pool already
has it. A file that doesn't match the release's checksum is refused, and then no machine is touched. After that:

1. It makes a backup of itself: the database and the settings, in `<data>/before-update`. If nightly backups are on, it
   makes one of those too.
2. It updates the machine it runs on. The dashboard is away for a few seconds, and then goes on.
3. It updates the other machines, one at a time, those with nothing to do first. When its turn comes, a machine
   finishes the jobs it has and takes no new ones.
4. It gives each machine a small test job, and goes on when that passes.

You can close the page. "Skip for now" leaves out a machine that is busy for long, and "Stop" ends the update after the
machine it is at. A machine that is offline updates when it's back.

If the new version doesn't start on a machine, or the test job fails, that machine goes back to its old version by
itself and the update stops there. The page shows the reason. You can try again, skip that machine, or roll
every machine back.

When an update has failed or is paused and a later version is out, the page offers to update to that one instead.

"Roll back" on the same page takes every machine back to the version before, the pool's own last. Jobs and settings are
kept.
When the new version changed how the pool keeps its jobs, the page warns you first: the job list then goes back to how
it was before the update.

The icon in the top bar, the menu bar or on the taskbar changes to the new version too, for a user who turned it on. On
a Mac and on Windows it closes and starts again by itself. GNOME shows the new one after you sign out and in.

A machine's helper, which setup calls its extras, restarts on the new version by itself. An AI session that Maison runs
there ends then and says why, and "Continue" on its page goes on with it. If the helper stays on another version
for more than two minutes, the dashboard says so, and the page has a "Restart extras" button. Restarting ends those
sessions too, and the page says when there are any. A helper that can't be restarted from the page
is restarted when you sign out on that machine and back in.

### How the pool looks for new versions

Only the machine that runs the pool asks GitHub. It reads one public file of the latest release, and sends nothing about
your pool. GitHub sees your network's internet address, as it does when you open its pages. Your other machines get the
new version from the pool.

Nothing is downloaded or installed until you choose to update. To stop the hourly check, turn off "Check GitHub every
hour" on the same page, or set `checkForUpdates` to `false` in `coordinator.json`. "Check for updates" still works then.

A pool without internet access, or one that reaches it only through a proxy, can't look. The page says so, and nothing
else changes: add new versions by hand. A pool that runs from a git checkout doesn't look either.

### Add a version by hand

For a build of your own, or a pool without internet access, add the version with an owner key, from any machine. This
builds one and adds it:

```bash
node scripts/release/build.mjs --indicators && node scripts/release/index.mjs release
maison update upload release
maison update list
```

`--indicators` puts the Mac's and Windows' icons in it, which are built on a Mac and on Windows first:
[Releases](releases.md#building) has the commands. Without it, an update leaves those two as they are.

### Where a machine keeps its versions

A machine keeps its last three versions, so an update needs no administrator and going back needs no download. The
installer's own files stay as they are, and the services start the version in use:

- Linux: `~/.local/share/maison-versions`
- macOS: `~/Library/Application Support/maison-versions`
- Windows: `%LOCALAPPDATA%\maison-versions`

`MAISON_VERSIONS` names another folder. When you run an installer again, the version it brings is the one in use from
then on.

## Before you update a machine by hand

Update the coordinator first, then the workers. A worker one version behind still works with a newer coordinator,
but an older coordinator doesn't work with newer workers. The coordinator sends optional message types only to
workers that declared them when they registered, and both sides ignore message types they don't know.

Back up the coordinator first, so a failed upgrade can't lose the pool's keys and history:

```bash
maison coordinator backup
```

The [runbook](RUNBOOK.md#back-up-restore-or-move-the-coordinator) has the backup's options and how to restore one.

Every build records its git commit, and every worker reports it. `maison worker list`, and the MCP `workers` tool,
mark a worker whose commit differs from the coordinator's as out of date. That works the same for every kind of
install.

## Update with a newer installer

Install the newer package over the old one. Each package keeps the configuration, keys and folders, and restarts
the services that were running:

- The MSI is a Windows Installer major upgrade. It stops the running `maison-coordinator` and `maison-worker`
  services before it changes the files, checks the new files and starts those services again.
- The pkg deletes the previous version's files in `/Library/Maison`, installs the new ones, checks them and restarts
  each user's running Maison services.
- The deb and rpm restart every running Maison unit that `maison setup status --all-users` lists.

Each one says which version it replaces and what is new since then. The Windows installer says it before you start, and
the pkg on the page that opens when it's done. The deb and the rpm say it in the terminal. To read it again later:

```bash
maison version --changes
```

When Node moves or is replaced, run `maison setup service` again too. The services run Node by its full path, and
the command finds Node again and rewrites them.

## Update one machine with maison update

Run it on the machine, as the user its services run as:

```bash
maison update            # to the release the coordinator runs
maison update v0.3.0  # to a release by its tag, version, id or commit
maison update --check    # say what it would do, and change nothing
```

A tarball install keeps each version in its own folder, with a link named `current` beside them. The services and
the `maison` command run through the link:

```
~/.local/opt/maison/current -> maison-0.3.0-4d5e6f7
~/.local/opt/maison/maison-0.3.0-4d5e6f7/
~/.local/opt/maison/maison-0.2.0-1a2b3c4/
```

On Windows the folder is `%LOCALAPPDATA%\Programs\Maison`, and `current` is a directory junction.

`maison update` does these things, in order:

1. It finds the release on the coordinator, with this machine's own key, and downloads its `.tar.gz`.
2. It checks the archive's SHA-256, unpacks it beside the other versions, and checks every file against the
   release's manifest. If anything doesn't match, it stops before changing anything.
3. It makes the new version the one in use and restarts the machine's Maison services, the coordinator first.
4. It waits until each service runs the new commit, then prints `OK: maison <commit> running`.
5. If a service doesn't come up within `--timeout` seconds, 300 by default, it goes back to the previous version and
   restarts them.
6. It keeps the three newest versions and deletes older ones.

Every run is logged to `<data>/logs/deploys.log`. `maison update --rollback` goes back to the version that ran
before the last update.

It needs no sudo or administrator. On Windows, the account Maison runs as may stop and start it. A tarball's service set
up before the `current` link runs its version folder itself, and `maison update` says to run `maison setup service`
once, after which updates only move the link.

## Update many machines from a script

To update a pool one machine at a time, with a smoke job on each before the next, use `scripts/canary-deploy.sh`. Each
line of its plan runs `maison update {release}` on that machine. The [runbook](RUNBOOK.md#release-a-version) describes
its plan file. To try a change on a staging coordinator first, use `scripts/staging.sh`.

## Move from a checkout to a package

A checkout install can't be upgraded to a package in place. To move a machine:

1. On a coordinator, back it up with `maison coordinator backup`.
2. Remove the services with `bin/maison setup uninstall --role ROLE`, where `ROLE` is `coordinator`, `worker` or `both`.
   The data stays.
3. Install the package and run `maison setup`.

The package's services have the same names as the checkout's, so `maison setup status` finds the services of
either kind of install.

## Check the services

After an update, check the services on each machine. `<role>` is `coordinator` or `worker`:

```bash
launchctl print gui/$(id -u)/io.github.archrival2.maison.<role> | grep -E 'state|pid|last exit'
systemctl --user status maison-<role>
tail -f <data>/logs/<role>.log
```

The first command is for macOS and the second for Linux.

On Windows, `schtasks /query /tn maison-<role>` shows the state. The [runbook](RUNBOOK.md#is-it-healthy) has the restart
and stop commands for each OS.

## Known limits

These are the limits of updating today:

- The icon on Windows' taskbar from before this version doesn't start a new one by itself. After the first update, it
  changes the next time you sign in.
- Maison in the Start menu or in Applications, and its icon there, only change with the installer. They open the version
  in use.
- If a computer is turned off in the minute of its own update, and the new version doesn't start, it can't go back by
  itself. The page says after 10 minutes that it hears nothing. Run `maison update --rollback` on that computer.
