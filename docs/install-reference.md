# Install reference

This page is for someone who has read [Install Maison](install.md) and needs more than it: installs without questions,
where the files go, and notes for each OS. Each section stands on its own.

## What each package installs

A package copies the program files, checks each one against the release's manifest and puts `maison` on the PATH. It
compiles nothing and changes no settings; `maison setup` does that.

| OS | Package | Program files | `maison` on PATH |
|---|---|---|---|
| Windows | `maison-<version>.msi` | `C:\Program Files\Maison` | `C:\Program Files\Maison\bin` on the system PATH |
| macOS | `maison-<version>.pkg`, in a `.dmg` | `/Library/Maison` | `/usr/local/bin/maison` |
| Debian, Ubuntu | `maison_<version>_all.deb` | `/opt/maison` | `/usr/bin/maison` |
| Fedora, RHEL | `maison-<version>-1.noarch.rpm` | `/opt/maison` | `/usr/bin/maison` |
| any other | `maison-<version>.tar.gz` or `.zip` | your choice | your choice |

Every machine needs git and Node: 22.19.0 or newer, or 24.5.0 or newer on Node 24. Node 23 isn't supported.
`maison setup prereqs` lists what is missing, with the command that installs it.

## The tarball

[Check the download](install.md#check-a-download), unpack it and link the launcher onto your PATH, as the user the
services will run as:

```bash
mkdir -p ~/.local/opt/maison ~/.local/bin
tar -xzf maison-0.3.0.tar.gz -C ~/.local/opt/maison
ln -sfn ~/.local/opt/maison/current/bin/maison ~/.local/bin/maison
```

The link points at `current`, which `maison setup` makes beside the version folder. Until then, run
`~/.local/opt/maison/maison-0.3.0/bin/maison setup`.

On Windows, unpack the zip to `%LOCALAPPDATA%\Programs\Maison`, and add `%LOCALAPPDATA%\Programs\Maison\current\bin` to
your PATH. Until `maison setup` has made `current`, run `maison-0.3.0\bin\maison setup` in that folder.
[Releases](releases.md) describes what a release contains.

## Installs without questions

A machine that nobody sits at joins with a code in place of the approval on the dashboard. Make one on the Access page
with "Add machine", or on the coordinator:

```bash
maison worker join-code                          # one use, valid for 60 minutes
maison worker join-code --uses 5 --expires 1440  # five machines, within a day
```

Then run the steps without questions, as separate commands:

```bash
maison setup discover
maison setup join --url https://mac-mini:7878 --code 4KQ7-PX2M
maison setup service --role worker --start
```

`maison setup join --approval` asks to join instead of using a code and waits up to 600 seconds, or
`--timeout SECONDS`, for the owner. It prints the code that the dashboard shows too. If the owner doesn't approve in
time, it exits with code 3 and the request stays
open. `--name NAME` gives the worker another name than the computer's. `--fingerprint F` refuses a coordinator
whose key fingerprint isn't F.

Use `--url` when the new machine is on another subnet, behind a VPN such as Tailscale, in WSL, or anywhere else mDNS
doesn't reach.

## An answers file

`maison setup --answers FILE.json` runs every step without questions. The answers file is a JSON object whose keys
are the options in camelCase: `role`, `url`, `joinCode`, `approval`, `timeout`, `name`, `fingerprint`, `data`,
`work`, `user`, `password`, `runAsSystem`, `port`, `start`, `removeData`, `installPrereqs` and `yes`.

```json
{ "role": "worker", "url": "https://mac-mini:7878", "joinCode": "4KQ7-PX2M", "start": true }
```

Windows needs no password. If you want Maison to have one ([when it helps](#windows-notes)), it goes only in this file
or at a prompt, never on the command line. Delete the file after setup; Windows keeps the password. An unknown key or
a value of the wrong type exits with code 2.

Each package takes an answers file its own way:

- The MSI takes public properties: `MAISON_ROLE`, `MAISON_URL`, `MAISON_JOIN_CODE`, `MAISON_DATA`, `MAISON_WORK`,
  `MAISON_FINGERPRINT`, `MAISON_PORT`, `MAISON_RUN_AS_SYSTEM`, and `MAISON_ANSWERS` for an answers file, which is the
  only way to pass a password. `MAISON_INSTALL_PREREQS=1` lets a quiet install (`msiexec /qn`) run winget first.
  They count in an install or an update, not in a repair of the version that is there. `MAISON_RUN_AS_SYSTEM` and
  `MAISON_ANSWERS` need an administrator's terminal.
- The pkg reads `/Library/Maison/setup-answers.json` if it is there before the install. It runs setup as the user
  the `user` key names, or as the user logged in at the screen. It makes the file readable only by root, and
  deletes it once setup has used it.
- The deb and rpm ask nothing and run no setup: run `maison setup --answers FILE` afterwards as the service's user.

## Where a job's tools come from

A worker finds the build tools a job needs, such as .NET, Go, Rust or Xcode, on its service's PATH.

A service doesn't read your login shell. On macOS and Linux the worker's service has the system's folders on its
PATH, plus `~/.dotnet`, `~/.dotnet/tools`, `~/.cargo/bin` and `/usr/local/go/bin`, where the usual installers put
.NET, Rust and Go. It also sets `DOTNET_ROOT`: to the one setup runs with, or to `~/.dotnet` when that exists. A
toolchain anywhere else needs its folder on the system's PATH, or a link in `/usr/local/bin`.

On Windows a service gets only the system's variables. So when the worker's service runs as your account, setup
gives it the system Path, then your own Path from the registry, then `%USERPROFILE%\.cargo\bin`,
`%USERPROFILE%\.dotnet` and its `tools`. It also sets `DOTNET_ROOT` when `%USERPROFILE%\.dotnet` exists. A folder you
add to your Path later reaches the worker when you run `maison setup service` again.

## Folders

Every machine has a data folder and, for a worker, a work folder:

- The data folder holds settings, keys, the job database and logs. It is small. Setup warns below 2 GB free.
- The work folder holds workspaces, clones, job folders and caches. It grows large and can be re-created, so a
  bigger disk is a good place for it. Setup warns below 20 GB free.

A folder Maison uses must be new, empty or already Maison's, and outside a git checkout. On macOS it must be on a
connected disk. Setup makes it owner-only; on Windows that is you, SYSTEM and Administrators. To choose the folders
without questions, pass them:

```bash
maison setup folders --data ~/maison --work /mnt/big/maison-work
```

Without a choice, the data folder is `$MAISON_HOME`, or else the OS's usual folder:
`~/Library/Application Support/maison` on macOS, `~/.local/share/maison` on Linux and `%LOCALAPPDATA%\maison` on
Windows. The work folder defaults to the data folder. To move a worker's work folder to another disk later, run
`maison worker move-data --to DIR` on that machine.

## Where things live

Outside the program files and the data and work folders, an install adds only its services and the `maison`
command on the PATH. The services are launchd agents named `io.github.archrival2.maison.<role>` on macOS, systemd
user units named `maison-<role>.service` on Linux and scheduled tasks named `maison-<role>` on Windows. `<role>` is
`coordinator` or `worker`.

In this table, paths are in the data folder unless the table says the work folder:

| What | Where |
|---|---|
| Settings and keys | `config/coordinator.json`, `config/worker.json` (mode 600, folder 700) |
| The coordinator's database | `db/maison.db` |
| Pushed commits, one bare repository per repository | `coordinator/repos/` |
| Uploads being received, temporary only | `bundles/` |
| Kept job artifacts | `artifacts/<job>/` |
| Warm clones and job folders, in the work folder | `worker/repos/`, `worker/jobs/` |
| Warm workspaces, in the work folder | `worker/ws/<repo>/<n>` |
| Each job's temporary folder, its `TMPDIR`, `TEMP` and `TMP`, in the work folder | `t/<job id>`, removed with the job |
| Package caches, in the work folder | `cache/{nuget,npm,pnpm-store,yarn,bun,go,pip,dotnet-home}` |
| Where the work folder is, if not the data folder | `config/folders.json`, written by setup and `maison worker move-data` |
| The coordinator's certificates | `config/tls/` |
| Logs, rotated at 20 MB | `logs/coordinator.log`, `logs/worker.log` |

Across Maison's docs, `<data>` means the data folder and `<coordinator>` the coordinator's host name or address.
The port is 7878 by default, and `coordinator.json` has it.

## Windows notes

These apply to Windows machines, with a package or a checkout:

- Turn on long paths for programs, so files deeper than 260 characters build, in an elevated PowerShell:
  `Set-ItemProperty HKLM:\SYSTEM\CurrentControlSet\Control\FileSystem LongPathsEnabled 1`. The worker reports the
  setting as the `longpaths` fact.
- Maison runs as your account, from a scheduled task that starts with the PC, before anyone signs in. It needs no
  password, and jobs find your files and the tools on your own PATH. They have your account's rights: on an
  administrator's account, administrator rights too.
- Without your password, two things don't work in jobs: shared folders on the network, such as `\\nas\data`, and
  sign-ins that Windows saved for you, such as GitHub's. The saved ones can work while you're signed in.
- If your jobs need those, run `maison setup service --role worker --with-password --start`. Setup asks for your Windows
  password, not your PIN; for a Microsoft account, it's that account's password. When you change your password, run it
  again. Mapped drives such as `Z:` never work in jobs, so use the folder's network address.
- `maison setup service --run-as-system` runs Maison as LocalSystem instead. Node, git and the .NET SDK installed with
  winget are machine-wide, so LocalSystem finds them.
- Windows resolves `<name>.local` only now and then, and never for LocalSystem. So the CLI and the worker
  resolve the name once and connect by IPv4. If that fails, they use mDNS discovery, then the last address that
  worked, from `<data>\config\resolved-hosts.json`. A DHCP reservation for the coordinator keeps its address stable.
- An exclusion in Microsoft Defender for the data and work folders speeds up builds.
- Windows has no sandbox, so a Windows worker never gets a job that needs one. To run those on this machine, add a
  worker in WSL beside the Windows one: Linux's sandbox, bubblewrap, works there. See [job isolation](sandbox.md).
- Logs are in `<data>\logs\worker.log`. `schtasks /end /tn maison-worker` restarts the worker within a minute.
- To drive Windows machines from another computer, turn on OpenSSH Server on them.

PowerShell's execution policy is Restricted by default, which blocks `npm.ps1` and other scripts. The commands on
this page call `npm.cmd` and run scripts with `-ExecutionPolicy Bypass` for that one process. To make plain `npm`
work in your own shells, run `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.

## A worker in WSL

A worker in WSL 2 runs Linux jobs on a Windows machine, sandboxed. Set it up in the distribution, Ubuntu here, as
your own user:

1. Turn on systemd: put `[boot]` and `systemd=true` in `/etc/wsl.conf`, then run `wsl --shutdown` from Windows.
2. To keep WSL running when no window is open, put `[wsl2]` `vmIdleTimeout=-1` and `[general]`
   `instanceIdleTimeout=-1` in `%UserProfile%\.wslconfig`. WSL starts with the first `wsl` command after Windows
   starts. A scheduled task at logon that runs `wsl.exe -d Ubuntu -e true` does that for you.
3. Install git, bubblewrap and Node 22.19.0 or newer: `sudo apt-get install -y git bubblewrap`, and Node from
   nodejs.org or NodeSource. Ubuntu's own `nodejs` package is often older.
4. Install the deb, then join with the coordinator's address. WSL's default network doesn't hear mDNS.

   ```bash
   maison setup join --url https://<coordinator address>:7878 --code CODE --name pc-1-wsl
   maison setup service --role worker --start
   sudo loginctl enable-linger $USER
   ```

The WSL worker has its own key and its own name; `<machine>-wsl` is a good one. It shows up as a Linux worker with
`sandbox=bwrap`.

## macOS notes

These apply to Macs:

- A coordinator that sleeps stops the pool. Keep its Mac awake with `sudo pmset -a sleep 0`, or turn on "Prevent
  automatic sleeping when the display is off" in the Energy settings.
- LaunchAgents run only while you are logged in, so turn on automatic login to keep them running after a restart.
- Data on an external or removable disk: launchd agents may not read removable volumes until the node binary is
  allowed to. macOS shows a "removable volume" prompt, or you give node Full Disk Access. A Homebrew upgrade of Node
  may ask again.
- The services wait up to 5 minutes for a data folder on a disk that isn't mounted yet, and never create it, so a
  missing disk can't turn into a new folder on the boot disk. A worker whose data folder disappears marks itself
  unhealthy until the folder returns.
- A case-sensitive volume turns case mistakes in includes and imports into real errors, as on Linux.

## Linux notes

These apply to Linux machines:

- The services are systemd user units, which stop when you log out unless lingering is on. Setup prints the command and
  doesn't run it: `sudo loginctl enable-linger $USER`.
- Logs are in `<data>/logs/worker.log`, and start-up errors in `journalctl --user -u maison-worker`.
- The worker's unit has `OOMPolicy=continue`, so the worker goes on when the system ends a job that filled the memory. A
  worker adds that line to a unit from an earlier version.
- A unit waits up to 5 minutes for its data folder, which covers USB disks that mount late, and restarts on any
  exit.

## A job's environment variables

A job gets only an allowlist of the worker's environment variables, plus those listed in
`jobEnv.pass` in `worker.json`. It never gets a `MAISON_*` variable.
