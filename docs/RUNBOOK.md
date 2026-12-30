# Maison runbook

This page is for the person who runs a Maison pool. It has the commands to check, restart, update and back up the pool.
It also covers sandboxes, the helper, encoders, image generation and indicators. It ends with common
problems and where each file is.

The examples use generic names. `<coordinator>` is the coordinator's host, and `<data>` is a machine's data folder,
which holds `config/`, `logs/` and `db/`. `<checkout>` is a machine's copy of the code, for an install from a git
checkout.

[Updating and rolling back](updating.md) says how each kind of install gets a new version.

## Is it healthy?

Open the dashboard at `https://<coordinator>:7878/`. From a terminal:

```bash
maison doctor                   # this machine and the pool: what is wrong, and what to do about it
maison worker list              # every worker and its version, "(out of date)" if behind
maison version --coordinator    # the coordinator's build
tail -50 <data>/logs/coordinator.log
```

`/api/status` has the same in JSON. It needs a key with the read scope. On the coordinator's machine:

```bash
curl -s --cacert <data>/config/tls/ca.crt -H "Authorization: Bearer $(maison token)" \
  https://<coordinator>:7878/api/status | head -c 2000
```

The coordinator and the worker are separate services. In this table `<role>` is `coordinator` or `worker`, and
`<label>` is `io.github.archrival2.maison.<role>`:

| | macOS (launchd agents) | Linux (systemd user units) | Windows (scheduled tasks) |
|---|---|---|---|
| State | `launchctl print gui/$(id -u)/<label> \| grep -E 'state\|pid\|last exit'` | `systemctl --user status maison-<role>` | `schtasks /query /tn maison-<role>` |
| Restart | `launchctl kickstart -k gui/$(id -u)/<label>` | `systemctl --user restart maison-<role>` | `schtasks /end /tn maison-<role>`: it starts again within a minute |
| Stop | `launchctl bootout gui/$(id -u)/<label>` | `systemctl --user stop maison-<role>` | as an administrator, `schtasks /change /tn maison-<role> /disable`, then `/end` as above; `/enable` turns it on again |
| Start-up errors | `<data>/logs/*.log` | `journalctl --user -u maison-<role>` | `<data>\logs\*.log` |

For another machine, run the same over ssh:

```bash
ssh you@pc-1 "schtasks /query /tn maison-worker; Get-Content <data>\logs\worker.log -Tail 50"
```

`maison doctor` checks one machine: Node, the installed files, the config files, free space, the services and the
logs, and whether the coordinator sees its worker. Then it checks the pool through the coordinator: its storage and
clock, each worker, and jobs that have waited more than 10 minutes. It changes nothing. It lists problems first, each
with what to do, and exits 1 when there is one. `--machine` leaves the pool out.

### Logs

Each log moves to `<name>.1` when it reaches its size, replacing the one before, so it takes at most twice that:

| Log | Where | Size |
|---|---|---|
| Each service's own log | `<data>/logs/coordinator.log`, `worker.log` | 20 MB |
| The per-user helper | `<data>/logs/helper.log` | 5 MB |
| Updates | `<data>/logs/deploys.log` | 1 MB |
| On Windows, what a program prints before its own log starts, and why it was started again | `<data>\logs\<role>.service.log` | 10 MB, checked when the program starts |
| On Linux, the same before the program's log starts | the journal: `journalctl --user -u maison-<role>` | the journal's own limits |

A job's log is in the coordinator's database. It stops at a limit of lines, and goes with the job when old jobs are
removed.

### A bug report

`maison report-bundle` writes `maison-report-<date>.tar.gz` with the versions, `maison doctor`'s checks, the
config files and the last 2000 lines of each log. Before it writes them it replaces secrets and keys, the machine's
and the user's names, worker names, the coordinator's address, private paths, and IP and email addresses. Read the
files before you send them, since it can't know every name.

## Release a version

Versions are semantic, 0.x until the public 1.0. Until then, a release that changes a command, a config file or the
database is the next minor version. A release with only fixes is the next patch. `CHANGELOG.md` has a section for
each version, newest first, and the release notes are that section.

### The release checklist

For each release:

1. As each change lands, write what changed for the people updating under `## X.Y.Z (not released yet)` at the top
   of `CHANGELOG.md`.
2. Run `node scripts/release/version.mjs set X.Y.Z`. It puts the version in every package file and dates the
   section.
3. Run the tests on Linux, macOS and Windows: `maison run --all-os`. They include the upgrade test from every
   earlier release, database included. GitHub doesn't run them, so don't tag a version until they pass.
4. Commit this on a branch and merge it with a pull request: `main` takes no direct pushes. Then tag the merged
   commit and push the tag: `git tag -a vX.Y.Z -m "Maison X.Y.Z"`, `git push origin vX.Y.Z`.
5. Run `node scripts/release/history.mjs add vX.Y.Z` and merge the changed `packaging/releases.json` with a pull
   request, so the next release is tested from this one too.
6. Build it on GitHub: `gh workflow run release.yml --ref vX.Y.Z`. It builds the archives and the installers,
   and puts them in a draft release with the version's CHANGELOG section as its notes.
   [Releases](releases.md#building-on-github) has the details.
7. Try the draft's installers, then publish the draft on GitHub's Releases page.
8. Add the release to the coordinator: download the draft's `release.json`, `.tar.gz` and `.zip` into a folder, then
   run `maison update upload <folder>`. To build it yourself instead, see below.
9. Update the machines in the dashboard, under Settings, Updates. For a machine that runs from
   a checkout, see [update a checkout](checkout.md#update-a-checkout).

A database migration that has been released never changes: add a new one. `node scripts/release/history.mjs check`
says if one has, and so does the upgrade test.

### Going back

The dashboard takes every machine back to the version before, under Settings, Updates. See
[updating](updating.md#update-every-machine-from-the-dashboard). By hand, on one machine:

`maison update --rollback`, or `maison update` with an older release, refuses a version that can't read this
machine's database or config files, before it changes anything. A newer version migrates the database and keeps a
copy from before, `<data>/db/maison.db.v<schema>.bak`. The refusal says whether there is one and how to put it back,
which loses what happened since. When an update goes back by itself because a service didn't start, it puts the copy
back too, and says where it keeps the newer database.

### Build and deploy

Build the [indicators for macOS and Windows](releases.md#building), then the release, and add it to the coordinator.
The dashboard then offers it, and every machine gets it from there with its own key:

```bash
npm test
node scripts/release/build.mjs --indicators && node scripts/release/index.mjs release
maison update upload release
```

From a script, deploy **one machine at a time**, as a canary. Each machine must be back on the new commit **and pass a
smoke job** before the next is touched. `scripts/canary-deploy.sh <tag>` does this:

1. It takes a deploy lock.
2. It goes through the machines in a plan file, one line each, coordinator first. A line is
   `worker-id|update command with {release}`. `{tag}` means the same.
3. It **stops at the first machine** that doesn't print `OK: maison <the tag's commit>`, or whose smoke job doesn't
   pass.

A machine that runs only the coordinator has no worker to run a smoke job. Its line is `coordinator|<command>`. Its
update prints `OK: coordinator <commit>`, and the coordinator must then report that commit in
`maison version --coordinator`. The script runs from any machine whose `maison` reaches the pool, and the plan's
commands reach the machines, by ssh for the others. For example:

```
coordinator|ssh pool-box '~/.local/bin/maison update {release}'
pc-1|ssh pc-1 'maison update {release}'
arm-worker|scripts/container-update.sh {tag} ~/maison-container maison-arm-worker
```

The first two machines are tarball installs. The third is a [container](containers.md), which runs a checkout.
The script asks the coordinator for the
release's commit (`maison update list`). For a tag the coordinator has no release of, it looks in a checkout next to
it instead: `MAISON_LIVE_CHECKOUT`, by default `<parent>/maison`. Don't
chain the steps by hand with pipes, as in `... | head -1 && ...`: a pipe hides the exit code.

If a step fails, stop there: the machines not yet touched still run the old commit. Each script prints
`OK: maison <commit> running`, or fails with the command to go back.

Update the coordinator first. Older workers keep working against a newer coordinator, but not the other way round.
A log of every run is in `<data>/logs/deploys.log`.

Before a risky change, try it on staging. Run `scripts/staging.sh start <ref>`, then
`MAISON_URL=http://127.0.0.1:7879 maison push`, `submit` or `workers`, then `scripts/staging.sh stop`.

## Reinstall a machine from scratch

To reinstall a pool as a new user would, the owner removes Maison from each machine and installs the tarball by
[install](install.md). Nothing in this list deletes anything by itself: each step says what to remove, and the owner
removes it.

**Before removing anything, keep what must survive.** On the coordinator, with an owner key:

1. A backup: `maison coordinator backup <safe place>/pool-$(date +%F).mbak`. It holds the database, the settings,
   the keys and the stored repositories, and is the way back if the reinstall goes wrong.
2. An archive of the whole data folder, beside the backup: `tar -czf <safe place>/maison-data-$(date +%F).tar.gz -C
   <parent> <data folder>`. Keep it until the new pool has run for a while. The `cache` and `worker` folders in it
   can be left out with `--exclude`, since workers rebuild them.
3. The settings that a fresh coordinator doesn't have, written to files you keep:
   - the schedules: `maison schedule list`, then `maison schedule show NAME --json` for each;
   - the plugins in the plugin folders that `definitions` names in the settings, and in `<data>/config/plugins`;
   - the secrets' names, with `maison secrets list`. The values aren't kept: you set each one again;
   - the model and agent settings: the dashboard's Settings page, or `GET /api/settings` with a settings key.
4. The repositories. Jobs run from what was pushed to the coordinator, so after the reinstall, `maison push` from
   each checkout puts it back. The git history itself is in your checkouts and their remotes, not the coordinator.
5. Check each copy before you delete what it copies. An archive must list to its end without an error, `tar -tzf
   <file> > /dev/null`, and hold the `db` and `config` folders. A backup must restore: `MAISON_HOME=<empty folder>
   maison coordinator restore <file>` into a folder of its own, which you remove afterwards. Before deleting a
   folder, also check that nothing outside it depends on it, such as git worktrees whose `.git` points inside it.

**Then, on each machine:**

1. List what is there: `scripts/leftovers.sh <folders>` on macOS and Linux, or `scripts\leftovers.ps1 -Dir
   <folders>` on Windows. Name the folders that hold checkouts and data folders. The scripts only read. They also
   show the folder each service runs its program from, wherever it is.
2. Remove the services with `maison helper uninstall` and `maison setup uninstall --role ROLE`. `ROLE` is `coordinator`,
   `worker` or `both`.
3. Delete the folders the list shows: the checkout, the data and work folders, and any test folders. Run the
   leftovers script again until it lists only what you keep.
4. Install the tarball as the user the services run as, by [install](install.md), and run `maison setup`.

**The one-time tasks** that need the owner, by OS:

- On Windows, `maison setup` asks once for administrator rights, to make the scheduled task Maison runs from. The task
  runs as your account, which may start and stop it, so later updates need no administrator.
- On Linux, run `sudo loginctl enable-linger $USER`, so the services keep running when you sign out. `maison setup`
  prints this command when it is needed.
- On macOS, nothing beyond `maison setup` is needed: the services are launchd agents in your account.
- For every worker, approve it on the dashboard's Access page, or join it with a join code. Each gets its own key.

**Then check:** `maison setup status` on each machine shows the services running as the right user, and
`maison worker list` on the coordinator shows every worker on the same commit. After that, `maison update` moves each
machine to a new release with no sudo or administrator, and `scripts/canary-deploy.sh` runs it on every machine.

## Roll back

[Going back](#going-back) says how to take every machine, or one, back to the version before. For a git checkout, see
[update a checkout](checkout.md#update-a-checkout). By hand, roll back the workers first and the coordinator last, the
reverse of an update.

## Switch an existing pool to keys and HTTPS

A new install uses keys and HTTPS from the start. A pool set up without them switches over in these steps. The
commands that involve keys are the owner's. Every machine first runs a version that has `switch-over`.

1. On the coordinator's machine, run `maison coordinator switch-over start`. Machines without a key keep working
   for 24 hours, or `--hours N`. Then restart the coordinator, with Restart in the table in
   [Is it healthy?](#is-it-healthy). It now serves
   HTTPS and plain HTTP on the same port, and still accepts requests without keys. Its log and `/healthz` show
   the key pin.
2. Become the owner if there is none: open the setup link in `<data>/config/setup-link.txt`. Or sign in with a
   one-time link from `maison dashboard link`, while the shared client token still works.
3. Each worker still on the shared token asks to join by itself, and keeps running jobs. On the Access page,
   compare each code with the worker's log and approve it. The worker saves its own key and the key pin,
   then reconnects over wss. A worker that is offline now can join later with a join code:
   `maison worker init --url URL --join CODE`.
4. On each machine with the CLI, run `maison login --url https://<coordinator>:<port>`, and approve it on the Access
   page with the scopes it needs. Then run `maison setup AGENT` for each agent, and
   `maison proxy` for OpenAI-compatible apps.
5. Check that every worker shows its own key on the Access page, with no worker on the "enrollment token". Check
   that jobs still pass.
6. Run `maison coordinator switch-over finish`, then restart the coordinator. Keys and HTTPS are now required, and
   the shared tokens stop working.

To go back before the last step, run `maison coordinator switch-over abort`, then restart. No keys are needed
again, and plain HTTP works beside HTTPS. So machines that already pinned the key, which use https, and the rest
both keep working. `worker.json` and `cli.json` keep the address as written. A worker or CLI rolled back to a version
without HTTPS still reaches the coordinator over plain HTTP. After `finish`, a rollback to a version without keys
isn't supported. [Keys, sign-in and HTTPS](access.md) explains keys, scopes and the key pin.

## Sandboxed jobs and agents

[Job isolation and coding agents](sandbox.md) explains the sandbox. These are the operator's tasks and the problems
that come up:

- Which machines can sandbox: `maison worker list --json` has the fact `sandbox`, which is seatbelt on macOS and
  bwrap on Linux. Linux needs bubblewrap, which the deb and the rpm bring along; with the tarball,
  install it yourself (`apt install bubblewrap`).
- Jobs run without the sandbox, apart from `--sandbox`, agents and sandboxed profiles. To keep jobs from
  repositories you haven't trusted in the sandbox, turn on "Run new projects in a sandbox" on the Settings
  page, under Jobs. Then add every repository you push yourself to "Trusted projects" there. An untrusted one can't
  use the Windows workers, and gets a fresh checkout and its own cache.
- "... .NET tests can't run in macOS's sandbox ...": the repository isn't trusted, and the pool's only sandboxes
  are Macs. Add it to `sandbox.trustedRepos` if it's yours, or add a Linux worker, whose sandbox runs .NET tests.
  Sandboxed .NET builds still run on the Macs, in one process. A job whose log says "macOS's sandbox blocked a
  local socket" met the same wall with a custom command. It was stopped at once rather than left to its timeout.
- A sandboxed job can't find something in the home folder: the sandbox reads only what is allowed in home, and a
  toolchain is installed there but not on the worker's PATH. Add it to worker.json, as in
  `"sandboxReadable": ["~/.sdkman/candidates/java"]`. Name only the folder it needs, never a parent that holds
  config or credentials.
- A job refused "network refused: host:443": its toolchain needs a registry the adapter doesn't list. Add the host
  to `sandbox.allowHosts` or the adapter's `network`, or mark the repository trusted.
- Agents: install the agent's CLI and sign in to it as the user the worker runs as. The worker offers it at its next
  start. Otherwise the worker logs "agent codex ...: not offered: not signed in". `agents.codex` in worker.json
  gives a path that isn't on PATH, and `false` hides it. `maison agent list` (MCP `list_agents`) shows where each
  agent is offered, and why it isn't where it is installed.
- Agents' costs: set a default budget and daily caps in coordinator.json, then restart the coordinator:
  `"agents": { "budget": { "turns": 30, "minutes": 20 }, "daily": { "*": { "runs": 50, "minutes": 240 } },
  "maxDepth": 3 }`. A refusal names the cap: "agent codex has run 50 time(s) today; its daily cap is 50 run(s)
  (agents.daily)".
- Flows and routing: `"chainBudget": { "minutes": 120, "costUsd": 5 }` caps what one chain uses in total. A chain
  is a compete group, a pipeline, or delegations by delegated agents. `"prefer": { "review": ["claude"] }` and
  `"cost": { "copilot": 0.5 }` steer "auto". A pipeline that stops early says which limit, as in "stopped: agent
  chain c-... has started 20 agent jobs; the limit is 20 (agents.chainJobs)". Its steps so far and their diffs
  stay. A pipeline moves on when a step's diff is stored. One interrupted by a coordinator restart continues within
  30 s.
- Sessions: a machine starts sessions only when its user turned that on under Extras in setup. The **Sessions** page
  offers the projects on those machines, and says why an agent can't start on one, such as "Claude Code isn't signed
  in". A session that ended early says why in its state: "over its turn budget (50)", "the agent exited (1): ...". Its
  snapshot stays in `<helper home>/msessions/<id>/` for 14 days, and its diff in the coordinator's
  `<data>/msessions/<id>.diff`. Copilot in such a session uses the user's own sign-in, and the credential store is fine
  there.
- Copilot CLI "not offered: signed in through the system credential store": a sandboxed run can't reach the
  credential store. Either leave Copilot to interactive use, or, if the user chooses, run
  `copilot config set storeTokenPlaintext true` and sign in again. That keeps the token in `~/.copilot`, where the
  sandbox's own config folder gets a copy.
- Sessions on the dashboard: on each machine, as the user whose sessions to share, open Maison, choose Extras, turn on
  "See your AI sessions on the dashboard" and add the project folders to share. For Claude Code's exact state, also
  run `maison helper hooks install`; `maison helper hooks remove` undoes it. A session can be missing from the list
  for three reasons: its project isn't inside a listed folder, it was last active more than `days` ago (default 7), or
  its file is in a format this version doesn't read. Such a file is skipped, and the others still show.

## Back up, restore, or move the coordinator

A backup is one encrypted file. It holds:

- the database, as a consistent snapshot taken while the coordinator runs;
- the coordinator's settings and keys, with its TLS CA key, which is the key workers and CLIs pin;
- the stored repositories;
- input files and artifacts only when asked, with `--with-assets` and `--with-artifacts`. Artifacts expire anyway.

### Nightly backups

Turn them on in the dashboard's Settings, under Backups, with a folder on the coordinator's machine and a passphrase.
The first one is made at once, and then one each night at the time you choose. If the machine was off at that time,
the backup is made when it starts. Each file is read back whole before it counts. The newest 7 are kept, or as many as
you choose, and other files in the folder are left alone.

When one fails, the main page of the dashboard says so with the reason, and the pool tries again every hour. Choose a
folder on another disk than the pool's, or on another computer: the page says when it is the same disk.

The pool doesn't keep the passphrase. It keeps the key made from it, in `config/backup.json`, readable by its own
account only. Restoring takes the passphrase itself, so keep it somewhere other than that machine.

### By hand

The passphrase is the owner's. **A lost passphrase means the backup can't be restored**; nobody can recover it. The
passphrase comes from a prompt, `--passphrase-file F` or `MAISON_BACKUP_PASSPHRASE`. On the coordinator:

```bash
MAISON_HOME=<data> maison coordinator backup /somewhere/safe/pool-$(date +%F).mbak
```

Restore goes into an **empty** install, with no `db/maison.db` and no `config/coordinator.json`. Restore refuses a
wrong passphrase, a damaged or cut-short file, or a target that already holds a coordinator, and writes nothing:

```bash
MAISON_HOME=<empty data folder> maison coordinator restore pool.mbak \
  [--public-url https://newhost.local:7878]
```

To move the coordinator to another machine, on any OS:

1. On the old machine, make a backup as above. Stop its coordinator service with Stop in the table in
   [Is it healthy?](#is-it-healthy), and keep it stopped:
   - macOS: remove `~/Library/LaunchAgents/io.github.archrival2.maison.coordinator.plist`;
   - Linux: `systemctl --user disable maison-coordinator`;
   - Windows: `Set-Service maison-coordinator -StartupType Disabled`.
2. On the new machine, install the same or a newer Maison, and `restore` into an empty data folder. Then install
   the service with `maison setup service --role coordinator --data <data> --start`.
3. The public address follows the new machine, and restore says what it changed. The keys are the same, so nothing
   pairs again. Workers that use mDNS find the new machine by themselves. A worker with a fixed `coordinatorUrl`
   needs it changed in `worker.json`, then a restart.
4. The certificate is reissued for the new names at first start. Browsers that trusted the old name need the CA
   certificate again, from the dashboard's Trust page.
5. Restore lists the settings that name folders on the old machine, such as `definitions`, `gitRepos` and `tls`
   files. Change them for the new machine.

Firewalls: the coordinator listens on its port, TCP 7878 by default, and advertises by mDNS on UDP 5353. The Windows
installer adds rules for both. On Linux, with ufw or firewalld on, open them yourself:

```bash
sudo ufw allow 7878/tcp && sudo ufw allow 5353/udp
sudo firewall-cmd --permanent --add-port=7878/tcp --add-service=mdns && sudo firewall-cmd --reload
```

macOS asks the first time.

## A worker that takes work only on request (laptops)

A machine someone works on, such as a laptop, shouldn't get overflow. Set this in its worker.json, then restart the
worker:

```json
"placement": "on-request"
```

It takes only jobs pinned to it with `--worker <name>`. Everything else waits for the other workers, and
`maison job <id>` says why: `<name> takes only jobs pinned to it`. Some jobs only it could run, for example
`--os linux` while it is the only Linux worker, or an agent only it offers. Such a job is refused at once with the
same hint. `maison agent list` shows its agents as "on request only: --worker <name>". Such a machine's disks are
never timed, and it reports their kind only. `"measureDisks": false` does the same on any worker.

## Move a worker's work folder to another disk

On the worker's machine, as the user its service runs as:

```sh
# what would move, and whether it fits
maison worker move-data --to /Volumes/Fast/maison-work --dry-run
maison worker move-data --to /Volumes/Fast/maison-work
```

It refuses when the destination can't hold everything plus 1 GB, and when the folder holds anything at all: it
becomes Maison's own folder, which an uninstall with `--remove-data` deletes. Before moving, it
shows both disks' kind and measured speed, which takes a few seconds each. So a move to a slow USB stick or a
network share shows first; `--no-measure` skips the timing. Then it does this:

1. It lets running jobs finish. The dashboard shows the machine as "moving its data", and `--wait-min` sets how
   long to wait, 60 minutes by default.
2. It stops the service.
3. It moves the folders: a rename on one disk, or across disks a copy checked file by file before the original is
   removed.
4. It records the new place in `<data>/config/folders.json`, and links the warm workspaces to their clones again.
5. It starts the service.

Any failure before the switch, Ctrl+C included, puts everything back. To move back, use
`--to <data folder>`. On the Settings page, under Machines, "Change" shows both folders and the free space.

Jobs' temporary files follow the work folder. Each job's `TMPDIR`, and `TEMP` and `TMP` on Windows, is
`<work>/t/<job id>`, and it's removed with the job. A job folder kept after a failure (`--keep-on-failure`) keeps
its temp folder until the job folder goes, across worker restarts too.

Programs put Unix sockets under `TMPDIR`. A socket's path has a limit, 103 characters on macOS and 107 on Linux, so
the work folder's path should stay under about 50 characters. When it's longer, jobs still run with a short temp
folder elsewhere, `/tmp/maison-<id>` or the system temp on Windows, and each job's log says why.

To move a coordinator's whole data folder, with its config and keys, use backup and restore as above.

## The per-user helper

[The per-user helper](helper.md) explains what it does. On a machine, as the signed-in user, open Maison, choose
**Extras** and turn on what that user allows. To set it up without those pages:

1. Run `maison helper init`, with `--url URL --join CODE` to pair with a join code.
2. Turn on what that user allows in `helper.json`.
3. Run `maison helper install`, which starts the helper at each login.

The machine's page on the dashboard lists what the helper does, under Extras. To try it without installing it, run
`maison helper run --console` in a terminal, and stop it with Ctrl-C. Its log is `<helper home>/logs/helper.log`.
It follows updates and rollbacks by itself. To cut it off, revoke its key, "helper <machine>-<user>", on the Access
page.

## Encoders

`maison worker list --json` lists each FFmpeg with every encoder, and whether its test encode passed. The worker log
says which encoders the build doesn't have: "ffmpeg: ffmpeg@8.0 not built with: ...". To add a build, put it
anywhere on the worker and name it in worker.json, then restart the worker:
`"tools": {"ffmpeg": [{"path": "...", "name": "tuned"}]}`. A GPU encoder that is listed but fails its test, such as
NVENC with an old driver, shows the error as its detail. `maxEncoderSessions` (default 8) caps the NVENC sessions
open on one GPU, counting other programs' sessions. [Encoding, images, screenshots and fine-tuning](media.md) covers
the encode plugin.

## Image generation

The owner sets this up, because it downloads ComfyUI and several GB of model weights. On the GPU machine, as the
signed-in user:

1. Install ComfyUI somewhere under the user's folders; the portable Windows build is simplest. Put
   `sd_xl_base_1.0.safetensors` in its `models/checkpoints`.
2. Let the helper start it: open Maison on that machine, choose Extras, and turn on "Start ComfyUI when a job needs
   it". To do it by hand instead, in `helper.json`, set `features.services.enabled: true`, put the ComfyUI folder in
   `features.services.folders`, and add this to `features.services.allow`. Keep `--listen 127.0.0.1`, because
   ComfyUI's API has no auth:

   ```json
   "comfyui": {
     "command": ["<ComfyUI>/python_embeded/python.exe", "-s", "ComfyUI/main.py",
                 "--listen", "127.0.0.1", "--port", "8188"],
     "cwd": "<ComfyUI>",
     "url": "http://127.0.0.1:8188",
     "healthPath": "/system_stats",
     "startTimeoutSec": 300
   }
   ```

3. Check it. Within 30 s of ComfyUI answering, `maison worker list --json` shows `comfyui@<version>` on that worker,
   with `checkpoint` ok. Then run `maison generate-image "test" --size 512x512 --steps 10 --out /tmp/img`.

When ComfyUI isn't found, check these:

- The worker logs a ComfyUI when it finds one: "comfyui: comfyui@0.3.x at http://127.0.0.1:8188 ...; checkpoint
  ok". It is quiet when there is none, as on most machines.
- On that machine, `curl http://127.0.0.1:8188/system_stats` must answer.
- A ComfyUI on another port needs its URL in worker.json: `"tools": {"comfyui": [{"path": "http://127.0.0.1:8190"}]}`.

An image job that waits says why in `maison job <id>`, as in "needs about 9000 MB of GPU memory, ... held by other
programs": a language model holds the GPU. While ComfyUI keeps a model loaded, the worker's back-off and other GPU
jobs count its GPU memory as another program's.

## Desktop indicators

[Desktop indicators](indicators.md) describes the apps. These are the operator's tasks and problems:

- The package builds make the macOS and Windows apps (`packaging/README.md`). To build one alone, use a Maison job
  (`indicators/README.md`). Every build runs the app's `--selftest`.
- Turn one on with `maison indicator on` as that user. It finds the coordinator and this machine's worker as the CLI
  does. `maison indicator show` says what it wrote. The app's log is `indicator.log` beside `connection.json`.
- "Can't reach the pool" that stays: the indicator reconnects every 10 s. Check the URL in connection.json, which
  `MAISON_URL` overrides, and that `/events` answers. A reverse proxy must pass WebSocket upgrades. On macOS, a
  `.local` name in that URL needs the Local Network permission (System Settings > Privacy & Security > Local
  Network). `maison indicator on` writes the address it found, which needs none.
- The menu has only "Change on the dashboard" for this machine: to pause it from the icon, open Maison there, choose
  Extras and turn on "Pause from the icon".
- To try the GNOME extension without touching a session, run
  `bash indicators/gnome/live-check.sh URL MACHINE FAIL_WORKER LONG_WORKER [URL2]`. It uses a headless shell and
  its own buses, and stops everything at the end.

## When something fails

Maison recovers from these by itself, with no restart by hand. Each ends with every job run once and finished, and
its log says what happened. `test/state/recovery.test.mjs` checks each one, with the times scaled down.

| What happened | What Maison does | What the job's log says |
|---|---|---|
| The coordinator stopped or crashed mid-job | Workers keep running their jobs and reconnect when it is back. It takes the jobs back and stores their results. | `re-adopted: <worker> reconnected and is still running the job` |
| A worker was killed, unplugged or lost the network for longer than 35 s | Its jobs go to another worker. When it comes back, it stops its copies, and their results don't count. A job that no other worker has started yet stays its own, with its result and files. | `requeued: worker <worker> went offline`, then `re-adopted: <worker> reconnected and has finished the job` |
| The coordinator itself stood still, or was away for longer than a job's time limit | Nothing: it counts silence and running times only while it is watching. | nothing extra |
| A worker is stopped or restarted while a finished job's files are on their way | It sends them first, for up to 15 seconds. An update from the dashboard waits until they are in. | nothing extra |
| A worker was killed while a job ran | What the job left running ends when the worker starts again. | nothing; `worker.log`: `<job> was still running here from before this start: ended` |
| A piece or plugin job fails for a reason of its machine, and every other machine that could run it is off | It waits for one of them as long as a pinned job does (`pinnedOfflineGraceSec`), then ends with the error it had. | `<worker> could not run it (...)`, then `no other machine that can run it came on within N s` |
| A job ran out of GPU memory, and no machine that is on has a larger GPU | It fails with that error. | `out of GPU memory on <worker> ...` |
| The coordinator stopped while a scheduled run fetched its code | The run starts when the coordinator is back. A fetch that fails is tried three times, a minute apart. | nothing; `maison schedule runs` shows the tries |
| A worker restarted mid-job | The coordinator takes its jobs back as soon as it reconnects without them. | `requeued: worker restarted without the job` |
| A job was sent but never started: the coordinator stopped right after sending it, or the worker dropped it | It is given out again, and that isn't counted as an attempt. A job given out 5 times that never started ends as an error. | `requeued before it started, so not counted as an attempt: <why>`; at the fifth, `the job was given out 5 times and never started; the last worker was <worker> (<why>)` |
| Some of a job's last lines reached the coordinator after its result | They are added to its log for a minute after the result, if they come from the worker that ran it. | the lines, after `finished` |
| A worker went away while it sent a job's artifacts | The verdict stands. The coordinator waits 5 more minutes for the worker to come back and send them again. After that, nothing of the cut upload is kept, and the job's artifacts say they were lost. | `artifacts lost: the upload from <worker> was cut off`, or `<worker> went offline before they arrived` |
| The network dropped for less than 35 s | Nothing: the job carries on, and its result arrives when the network is back. | nothing extra |
| The network dropped, or the coordinator restarted, while a job fetched its files | The worker tries again for up to 2 minutes and goes on where it stopped. `maison artifacts` tries again for 30 s, and never leaves a half file under its real name. | nothing extra |
| A computer fell asleep or lost its network while it sent an input file | The coordinator ends that connection after a minute. Run the same command again: it waits for that, then sends the rest. | nothing extra |
| A job's file contains one of its secrets and isn't text | It isn't sent, since it can't be cleaned. The other files are. | `artifacts: not sent, because a secret is in it and only text files can be cleaned: <files>` |
| A job prints faster than the network carries it | The job isn't slowed down. Lines in the middle of its log are left out. Its result is worked out on the worker from its last 100,000 lines, so it stays right. | `<n> line(s) of output are left out here: they came faster than the network carries them` |
| A job's output or test reports can't be read within a minute | The job ends as an error if its command went well, never as passed. A failed one stays failed. | `the job's output and test reports couldn't be read: <why>` |
| The coordinator's disk is full | Requests that write fail with "the coordinator's disk is full", and `/healthz` says so. Workers keep finished results and send them again every 30 s, so nothing is lost. Free some space and it carries on. At start, the coordinator waits until there is room. | nothing extra once there is room |
| The power went out, or a machine was reset, just after a file was written | An input file, a list of files or a git branch that is there but empty is noticed, and fetched or asked for again. | nothing extra |
| Somebody pushes, or the repositories are cleaned up, during the nightly backup | The backup leaves out what a push has for a moment only. The clean-up and the backup wait for each other. | nothing extra |
| A worker's disk is full | The job fails, and the worker takes the next one. | `the work folder on <worker> ran out of space` |
| The coordinator's database is locked by another program | Requests fail with "locked by another program" until it is free. At start, the coordinator waits up to a minute. | nothing extra |
| The coordinator's database is damaged | The coordinator doesn't start (exit 78) and leaves the file as it is. Restore a backup ([Back up, restore, or move the coordinator](#back-up-restore-or-move-the-coordinator)). | nothing: the coordinator is stopped |
| The clock jumped (a wrong time corrected, a laptop that slept) | Nothing: Maison times heartbeats and job deadlines with a clock that doesn't jump. | nothing extra |

## Common problems

| Symptom | Look at | Fix |
|---|---|---|
| Worker shows "(out of date)" | `maison worker list` | [Update it](updating.md). It still runs jobs meanwhile. |
| Job waits with "worker X is offline" | `maison job <id>`, its `waitingBecause` | Bring the worker back within `pinnedOfflineGraceSec` (default 10 min), or submit again without `requirements.workerId`. After the grace period the job fails. |
| Job waits with "matching worker(s), none online" | `maison job <id>`, its `waitingBecause` | Turn on one of the machines it names. If none of them can run it for 24 hours, the job fails and says so. |
| Coordinator stops: "port N is in use by another program" (exit 78) | `lsof -nP -iTCP:N -sTCP:LISTEN`, or on Windows `Get-NetTCPConnection -LocalPort N -State Listen` | Stop the other program, or set `"port"` in `coordinator.json`, restart, and give workers the new address ([Networks](networks.md)). |
| "maison: needs Node 22.19.0 or newer (on Node 24, 24.5.0 or newer; not Node 23); this is Node X" | `node --version` in the service's environment: the unit's or plist's node path | Install a supported Node and run `maison setup service` again, which writes the new node's path into the service. |
| Worker refused: "this key belongs to worker A; it can't connect as B" (close code 4005) | `maison keys list`, the key for A | The worker was renamed, or its key was copied from another machine. Give it a key of its own and revoke the old one ([Keys, sign-in and HTTPS](access.md)). |
| Worker can't find the coordinator, with no `--url` | `worker.log`: "no coordinator found"; `maison discover --times 5` on that machine | mDNS doesn't reach it: another subnet, a VPN, WSL's NAT network or blocked multicast. Give `--url` ([Networks](networks.md)). |
| Mac renamed itself `mac-mini-2` | `scutil --get LocalHostName` | Run `sudo scutil --set LocalHostName mac-mini`. |
| Coordinator won't start after unplugging the disk | `log show --predicate 'eventMessage CONTAINS "maison"' --last 1h` | It waits for the volume and starts when it is mounted. |
| Encode refused: "has no X (not built in)" | `maison worker list --json`, the FFmpeg's `caps` | Install an FFmpeg built with it, or add one by path ([Encoders](#encoders)). |
| `maison encode` fails "checking the joined result" | `maison logs <check job>` | The joined file's frames or length differ from the input, usually from a source whose timestamps restart. Run it unsplit with `--param`, or with `shards: {"time": false}` over MCP, or remux the source first. |

## Where things are

This table is for an install from a git checkout. `packaging/README.md` lists where a native package puts its
files.

| What | macOS | Linux | Windows |
|---|---|---|---|
| Code | `<checkout>` | `<checkout>`, such as `~/maison` | `<checkout>`, such as `C:\maison` |
| Data, config, keys | `<data>`, with `config/coordinator.json`, `config/worker.json` and `config/secrets.json`; by default `maison-data` next to the checkout | the same; by default `~/.local/share/maison` | the same; by default `maison-data` next to the checkout for a worker, or `%LOCALAPPDATA%\maison` for a coordinator |
| Work folder: workspaces, clones, caches | the data folder, unless `config/folders.json` or `MAISON_WORK` says otherwise | the same | the same |
| Database (coordinator) | `<data>/db/maison.db`; its schema version is `PRAGMA user_version` | the same | the same |
| Services | launchd agents `io.github.archrival2.maison.coordinator` and `io.github.archrival2.maison.worker` | systemd user units `maison-coordinator` and `maison-worker` | scheduled tasks `maison-coordinator` and `maison-worker` |
| Staging | `scripts/staging.sh`, `../maison-staging`, `../maison-staging-data`, port 7879 | none | none |
