# Install Maison

This page is for someone installing Maison for the first time. After reading it, you have a pool of one machine that
runs your jobs, and you know how to add more machines to it.

Start with one machine that stays on and awake: the pool stops while that machine sleeps.

## Install it

Download the file for your system from the [latest release](https://github.com/archrival2/maison/releases/latest).
You can [check a download](#check-a-download) before you open it.

### Windows

Open `maison-<version>.msi`. Maison needs Node and Git; the installer names the ones your PC doesn't have, and gets
them with winget when you choose to continue. When Windows warns that it doesn't know the publisher, choose More info,
then Run anyway.

At the end, choose "Set up Maison". Later, Maison is in the Start menu.

### macOS

Install [Node](https://nodejs.org/en/download) and git first, if your Mac doesn't have them. Then open
`maison-<version>.dmg`, and "Install Maison" in it. If macOS stops it the first time, open System Settings, Privacy &
Security, and choose Open Anyway.

When it finishes, setup opens in your browser. Later, Maison is in Applications.

### Linux

Install the package for your distribution, then start setup as yourself, without sudo:

```bash
sudo apt install ./maison_<version>_all.deb        # Debian, Ubuntu
sudo dnf install ./maison-<version>-1.noarch.rpm   # Fedora, RHEL
maison setup
```

Maison needs Node 22.19 or newer, and Node 24 is the best choice. When your distribution's own is older, get it from
[NodeSource](https://github.com/nodesource/distributions). For any other system, there is a
[tarball](install-reference.md#the-tarball).

### Check a download

Each release has a file named `SHA256SUMS`, with the SHA-256 hash of every file. Checking against it shows that your
download arrived whole. Save it in the same folder as the download, and run the command for your system there:

```bash
sha256sum -c --ignore-missing SHA256SUMS       # Linux
shasum -a 256 -c --ignore-missing SHA256SUMS   # macOS
```

It prints the file's name and `OK`. On Windows, run this in PowerShell and compare the hash with the file's line in
`SHA256SUMS`. Capital letters make no difference:

```powershell
Get-FileHash .\maison-<version>.msi
```

GitHub also keeps a signed record of where each file was built. With the [GitHub CLI](https://cli.github.com) 2.49 or
newer, check it with `gh attestation verify <file> --repo archrival2/maison`. Some Linux distributions have an older
version.

## Set up the first machine

Setup asks where to keep Maison's files and does the rest:

1. Choose "Start a pool here".
2. Pick the disk for Maison's files. Builds take space, so pick one with room to spare.
3. Setup starts Maison and checks which build tools the machine has. The check can take a minute or two.
4. Choose "Open the dashboard". You are the pool's owner, signed in.

On the way, your computer asks you two things. It asks whether to trust the pool's certificate, so that the dashboard
opens without a warning; if you say no, everything else still works, and you can
[do it later](access.md#browsers-and-the-certificate). Windows also asks for permission to start Maison with the PC.

To see it work, run a repository's tests:

```bash
cd ~/src/my-app
maison run
```

A pool can be told to run repositories you haven't trusted in a sandbox. [Job isolation](sandbox.md) explains how.

[Running jobs](jobs.md) covers what to do next.

## Connect your AI apps

Setup's last page finds Claude, Codex, GitHub Copilot, Grok Build, Antigravity, Qwen Code, Kimi Code and opencode on
your machine, as desktop apps or on the command line. Choose "Connect" for each one that may run builds and tests on
your pool. Then quit the app and open it again. [MCP tools](mcp.md) lists what an app can do once it's connected.

## Change a machine's settings

Open Maison again on any machine of the pool, from its app menu or with `maison setup`. The page that opens has a
line for each subject, with "Change" beside it:

- **Jobs on this computer**: any time, only when a job names it, or not at all for now. You also set how many it runs at
  once, and whether renders and encodes wait while you use the keyboard or mouse.
- **AI apps**: connect or disconnect them.
- **Projects for coding agents**: add a project's folder, and the coding agents that work in it learn to build and test
  on the pool. Maison adds a marked section to the project's `AGENTS.md`, `CLAUDE.md` and
  `.github/copilot-instructions.md`, and "Remove" takes it out again.
- **Icon and extras**: show Maison in the menu bar, the top bar or the taskbar. Extras let you see or start your AI
  sessions from the dashboard, take screenshots of your apps, let agents open and look at your apps, or start ComfyUI
  when a job needs it. These run as you, and [the helper](helper.md) explains each one.
- **Files**: move its builds, copies of your code and caches to another disk.
- **Health**: check this computer and its connection to the pool. When something is wrong, it says what to do. "Repair"
  reinstalls Maison's background services, and "Save" makes a file for a bug report, without your keys.

"Leave or remove Maison" at the bottom takes the machine out of the pool, or deletes Maison's data. After leaving, the
dashboard shows the machine as offline until you remove it there.

## New versions

Maison checks GitHub for a new version every hour, and the dashboard tells you when there is one. It doesn't install
anything by itself. [Updating and rolling back](updating.md) explains the update, and how to turn the check off.

## Add more machines

Install Maison on the new machine and let it open setup there. [Add a second computer](how-to/add-a-computer.md) shows
each step with pictures:

1. Choose "Join this pool". If setup doesn't find your pool, choose "Join an existing pool" and type the name of
   the machine that runs it.
2. Check where Maison will keep its files, and choose "Join". The page shows a code of four characters.
3. Your dashboard now asks about the new machine. If it shows the same code, choose "Approve".
4. Back on the new machine, confirm that the codes matched. Setup does the rest.

The new machine runs jobs for the pool and can send jobs to it too.

## A computer that only sends jobs

Your laptop may be too small, or too busy, to work for others. Turn off "Run jobs on this computer" before you choose
"Join": the computer then sends jobs to the pool and runs none. Nothing starts with the computer, and Maison keeps no
files on it apart from your key and settings. To run jobs there after all, open Maison again and choose "Set up" beside
"Run jobs on this computer".

## Without a browser

`maison setup --terminal` asks the same questions as text. Over SSH, and on Linux without a desktop, setup does that by
itself. At the end it shows a link to the dashboard, to open on another machine. The link works once and makes you the
pool's owner.

## When something goes wrong

These are the usual cases:

- You closed the page too early: open Maison again from the Start menu or Applications, or run `maison setup`. It goes
  on where it was, or offers to open the dashboard.
- Setup stopped with an error: it names the file with the details, `logs/setup.log` in the folder you chose for Maison's
  files.
- Setup doesn't find the pool: a firewall may block UDP port 5353, or the machine may be on another network. Type the
  address instead. [Networks](networks.md) has the details.
- Something else: open Maison and choose "Check now" beside Health. In a terminal, `maison doctor` does the same.

## Remove Maison

Removing Maison keeps its data, in case you install it again:

- Windows: Settings, Apps. To delete the data too, open the installer again and choose Remove there.
- macOS: open "Remove Maison" in Applications, Utilities. It says where the data is, in case you want to delete that
  too.
- Linux: `sudo apt remove maison` or `sudo dnf remove maison`.

To delete the data as well, do that before you remove the program. Open Maison, choose "Leave or remove Maison" and then
"Remove" beside "Remove Maison's data". It names the folder and asks once more. If files of
your own are in that folder, it deletes nothing and names one of them. In a terminal,
`maison setup uninstall --role both --remove-data` asks too, and keeps such a folder.

## More

These pages go on from here:

- [Install reference](install-reference.md): installs without questions, the tarball, folders, workers in WSL, and notes
  for each OS.
- [Install from a git checkout](checkout.md), to work on Maison itself.
- [Updating](updating.md), and [keys, sign-in and HTTPS](access.md).
