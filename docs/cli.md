# Command reference

This page is for anyone using the `maison` command. It lists every command, with the same text as
`maison COMMAND --help`, because both come from one definition. `maison` with no arguments shows the commands
most people need.

## Exit codes

Every command exits with one of these. A command lists its own only when they say more.

- 0: it worked: the job passed, or the command did what it says
- 1: the work ran and failed: a build or tests failed, or you answered no
- 2: it couldn't be done: a wrong argument, the coordinator unreachable or refusing, or no such job or worker. The message on stderr says which.
- 3: still running: the output ends with the command to keep waiting

## Options for every command

Every command takes these, except the few that pass their arguments on to another program:

- `-v, --verbose`: show each request to the coordinator, its status and time, and the detail behind an error
- `-q, --quiet`: print the result and errors only, no progress lines
- `--no-color`: no colour, as when NO_COLOR is set. Colour is only ever used at a terminal.
- `--no-input`: never ask a question. A command that would ask stops and names the option to pass.

## Start here

The commands in this group:

- [maison login](#maison-login): connect this machine to your coordinator and save a key
- [maison run](#maison-run): build or test this folder on the pool, and wait for the verdict
- [maison workers](#maison-worker-list): list the workers, with each one's state, OS and jobs running
- [maison setup](#maison-setup): set up this machine, or point a coding agent at Maison

### maison login

Connect this machine to your coordinator and save a key.

```sh
maison login [--url URL] [--name NAME] [--fingerprint F]
```

Examples:

```sh
# finds the coordinator on this network and shows a code
maison login
# a coordinator at a fixed address
maison login --url https://mac-mini:7878
```

Options:

- `--url URL`: the coordinator's address. Without it, login looks on this network.
- `--name NAME`: what the key is called on the Access page. The default is this computer's name.
- `--fingerprint F`: the pool's key fingerprint, from its Access page. Needed when the pool was set up anew.

Login shows a code. The owner approves it on the dashboard's Access page and picks what the key may do. Nobody copies a key by hand.

See also: `maison whoami`, `maison config`.

### maison run

Build or test this folder on the pool, and wait for the verdict.

```sh
maison run [PATH] [options]
```

Examples:

```sh
# test the repository here: its type and action are worked out
maison run
# once on every OS, with one combined result
maison run --all-os
# split the test suite across 4 workers
maison run --shards 4
# a sweep, one piece per value
maison run --over n=1..200 --command "python sim.py --seed {n}"
```

Options:

- `--type T`: the kind of project, such as node, dotnet or shell. Usually worked out from the files.
- `--action A`: build, test or run. The default is test.
- `--command CMD`: the command to run, for --type shell or a sweep
- `--os OS`: run on this OS. One of: `macos`, `linux`, `windows`.
- `--worker W`: run on this worker only
- `--needs FACT`: a fact the worker must have, such as docker, linux or node=24. Give it more than once, or as a list.
- `--all-os`: run once on each OS, on the best worker of each
- `--same GLOB`: with --all-os: files that every system must write the same, such as 'out/*.txt'
- `--shards N`: split the test suite, or a sweep, into N pieces
- `--over NAME=VALUES`: a sweep: NAME=1..200 or NAME=a,b,c. {NAME} in --command is the value
- `--wait SEC`: wait up to SEC seconds for it to finish. At a terminal it waits until the job ends, and Ctrl-C stops waiting. Elsewhere the default is 25, and the most is 50.
- `--json`: print JSON instead of text. Its fields are stable.
- `-o, --out DIR`: the folder the files go into. For a sweep: each piece's log goes into DIR/logs, and a file that several pieces made into a folder for each, such as DIR/piece-1.

Advanced options:

- `--arg A`: an argument for the build or test tool, as typed. Give it more than once.
- `--artifacts GLOB`: files to keep after the job, such as '*.trx'. Download them with maison artifacts.
- `--clean`: start from a clean workspace. Workers keep one per repository.
- `--keep-on-failure`: a fresh checkout, kept for a day on the worker if the job fails
- `--sandbox`: run sandboxed: no keys, and network only to package registries
- `--secret NAME`: give the job a named secret as an environment variable
- `--label L`: run on a worker with this label
- `--version V`: the tool version the worker must have, such as 8.0 for dotnet
- `--cwd DIR`: the folder in the repository to run in
- `--repo NAME`: the repository's name on the coordinator. The default is the folder's name.
- `--timeout SEC`: cancel the job after SEC seconds
- `--shard-size K`: a sweep's values per piece, instead of --shards
- `--fail-fast`: stop starting a sweep's pieces after one fails
- `-f, --force`: overwrite files that are already in the folder
- `--full`: upload the whole snapshot, even what the coordinator already has

PATH is a folder in a git repository, and the default is the current folder. The snapshot holds the latest commit and your uncommitted changes. Your branch and index stay as they are. The first line printed is the verdict.

Exit codes:

- 0: passed
- 1: failed: the build or the tests
- 2: an error: no worker can run it, the push was refused, it was cancelled, or it passed but not all of its files came into --out
- 3: still running: the output ends with the command to keep waiting

See also: `maison job`, `maison logs`, `maison artifacts`.

### maison setup

Set up this machine, or point a coding agent at Maison.

```sh
maison setup [STEP] [options]
maison setup claude|codex|copilot|grok|antigravity|qwen|kimi|opencode
```

Examples:

```sh
# asks a few questions, in the browser or the terminal
maison setup
# join a coordinator as a worker
maison setup join --url https://mac-mini:7878 --code 4KQ7-PX2M
# add Maison's MCP server to Claude Code
maison setup claude
```

See also: `maison setup --help`, [releases.md](releases.md).

## Jobs

The commands in this group:

- [maison job](#maison-job): a job's or a group's result, verdict first
- [maison logs](#maison-logs): a job's output: its start and end, with the omitted lines counted
- [maison artifacts](#maison-artifacts): download a job's kept files
- [maison cancel](#maison-cancel): stop a job, or every job of a group
- [maison bisect](#maison-bisect): find the commit that broke a test, a command or a build
- [maison artifacts list](#maison-artifacts-list): the names and sizes of a job's kept files
- [maison artifacts forget](#maison-artifacts-forget): delete a job's kept files now, before the 7 days are up

### maison job

A job's or a group's result, verdict first.

```sh
maison job ID [--wait SEC] [--json]
```

Examples:

```sh
# the result now
maison job j-3f2a9c41d0
# wait up to 50 seconds for a group
maison job g-81c0d2aa17 --wait 50
```

Options:

- `--wait SEC`: wait up to SEC seconds for it to finish. The default is not to wait.
- `--json`: print JSON instead of text. Its fields are stable.

Exit codes:

- 0: passed
- 1: failed: the build or the tests
- 2: an error: no worker can run it, the push was refused, it was cancelled, or it passed but not all of its files came into --out
- 3: still running: the output ends with the command to keep waiting

See also: `maison logs`, `maison cancel`.

### maison bisect

Find the commit that broke a test, a command or a build.

```sh
maison bisect ID [--good REF] [--test NAME]
maison bisect --good REF (--test NAME | --command CMD) [--os OS]
```

Examples:

```sh
# from a failed job, back to where the pool last saw it pass
maison bisect j-3f2a9c41d0
# back to a commit you know worked
maison bisect j-3f2a9c41d0 --good v1.2
# this folder and a command: anything but 0 means broken
maison bisect --good v1.2 --command "python check.py" --os linux
```

Options:

- `--good REF`: a commit, tag or branch where it worked. The default is the newest one where the pool saw it pass.
- `--test NAME`: the test, when several failed or no job is given
- `--command CMD`: a command that fails when it's broken. It ends with 125 when a commit can't be tested.
- `--os OS`: the system to test on, when it failed on several. One of: `macos`, `linux`, `windows`.
- `--runs N`: run each commit N times, for a test that fails only now and then
- `--wait SEC`: wait up to SEC seconds for it to finish. At a terminal it waits until the end, and Ctrl-C stops waiting. Elsewhere the default is 25, and the most is 50.
- `--json`: print JSON instead of text. Its fields are stable.

Advanced options:

- `--type T`: the kind of project, such as node or dotnet. Without an ID it's worked out from the files.
- `--action A`: build, test or run. The default is test.
- `--arg A`: an argument for the build or test tool, as typed. Give it more than once.
- `--cwd DIR`: the folder in the repository to run in
- `--repo NAME`: the repository's name on the coordinator. The default is the folder's name.
- `--timeout SEC`: cancel a run after SEC seconds

Maison tests several commits at once, one on each machine of that system, and goes on when this computer is off. At the end it runs the commit it found and the one before it three more times each. Only the main line of history is searched: when a merge broke it, the output has the command that looks inside.

Exit codes:

- 0: the commit is found
- 1: it fails, but no single commit is to blame: the output lists the commits left, or says that the result is unsteady
- 2: it couldn't be done: it passes now, the good commit doesn't pass, no machine can run it, or it was cancelled
- 3: still running: the output ends with the command to keep waiting

See also: `maison run`, `maison job`, `maison cancel`, [how-to/find-the-commit.md](how-to/find-the-commit.md).

### maison logs

A job's output: its start and end, with the omitted lines counted.

```sh
maison logs ID [--budget CHARS] [--offset N] [--limit N] [--follow] [--raw]
```

Examples:

```sh
# the start and the end, within 20000 characters
maison logs j-3f2a9c41d0
# lines 120 to 199
maison logs j-3f2a9c41d0 --offset 120 --limit 80 --budget 0
# new lines as they come
maison logs j-3f2a9c41d0 --follow
```

Options:

- `--budget CHARS`: print at most CHARS characters. 0 prints everything
- `--offset N`: start at line N
- `--limit N`: print N lines
- `--follow`: keep printing new lines until the job ends, or for --wait seconds
- `--wait SEC`: wait up to SEC seconds for it to finish. The default is 25.
- `--json`: print JSON instead of text. Its fields are stable.

Advanced options:

- `--raw`: keep terminal control sequences, for saving to a file

Exit codes:

- 0: printed
- 2: no such job
- 3: --follow stopped while the job was still running

See also: `maison job`.

### maison artifacts

Download a job's kept files.

```sh
maison artifacts ID [-o DIR] [--wait SEC] [--force]
maison artifacts list ID
maison artifacts forget ID
```

Examples:

```sh
# into artifacts-j-3f2a9c41d0
maison artifacts j-3f2a9c41d0
# an all-OS group: one folder per OS
maison artifacts g-81c0d2aa17 -o out
# names and sizes only
maison artifacts list j-3f2a9c41d0
```

Options:

- `-o, --out DIR`: the folder the files go into. The default is artifacts-ID.
- `--wait SEC`: wait up to SEC seconds for it to finish. The default is 25, while they upload.
- `-f, --force`: overwrite files that are already in the folder

Files keep their relative paths. Nothing is written into .git, .github, .vscode or similar folders. Stored files go after 7 days.

Exit codes:

- 0: downloaded
- 2: the job kept no files
- 3: still uploading

See also: `maison artifacts forget`, `maison run --artifacts`.

### maison artifacts list

The names and sizes of a job's kept files.

```sh
maison artifacts list ID [--wait SEC] [--json]
```

Examples:

```sh
# one line per file
maison artifacts list j-3f2a9c41d0
```

Options:

- `--wait SEC`: wait up to SEC seconds for it to finish. The default is not to wait.
- `--json`: print JSON instead of text. Its fields are stable.

Exit codes:

- 0: listed
- 2: the job kept no files
- 3: still uploading

See also: `maison artifacts`.

### maison artifacts forget

Delete a job's kept files now, before the 7 days are up.

```sh
maison artifacts forget ID [--yes]
```

Examples:

```sh
# frees the coordinator's disk
maison artifacts forget j-3f2a9c41d0
# every job of a group, without asking
maison artifacts forget g-81c0d2aa17 --yes
```

Options:

- `-y, --yes`: don't ask first. Without a terminal, nothing asks.

For a group, it asks first at a terminal.

Formerly `maison forget-artifacts`, which still works until the next release.

See also: `maison artifacts`.

### maison cancel

Stop a job, or every job of a group.

```sh
maison cancel ID [--json]
```

Examples:

```sh
# one job
maison cancel j-3f2a9c41d0
# every piece of a group
maison cancel g-81c0d2aa17
```

Options:

- `--json`: print JSON instead of text. Its fields are stable.

See also: `maison job`.

## Bigger work

The commands in this group:

- [maison plugin](#maison-plugin): renders, encodes and other work that splits across the pool
- [maison app](#maison-app): open an app on several systems and look at it
- [maison agent](#maison-agent): AI coding agents on the pool: ask, review, patch, compete
- [maison schedule](#maison-schedule): nightly and triggered runs
- [maison plugin list](#maison-plugin-list): the coordinator's plugins, their parameters and where they run
- [maison plugin run](#maison-plugin-run): run a plugin, split into pieces that go to free workers
- [maison plugin new](#maison-plugin-new): start a plugin of your own, with a script that already works
- [maison plugin check](#maison-plugin-check): say what a plugin does, or what to fix
- [maison app open](#maison-app-open): open an app on each machine that allows it
- [maison app do](#maison-app-do): take new pictures of an open app
- [maison app close](#maison-app-close): close an open app on every machine
- [maison agent list](#maison-agent-list): which coding agents the pool offers, and where
- [maison agent ask](#maison-agent-ask): ask a coding agent a question about this repository
- [maison agent review](#maison-agent-review): have a coding agent review a change
- [maison agent patch](#maison-agent-patch): have a coding agent make a change, returned as a diff
- [maison agent compete](#maison-agent-compete): several agents each make a patch; the passing ones are ranked
- [maison agent pipeline](#maison-agent-pipeline): one agent implements, the tests run, another reviews, repeat
- [maison agent init-docs](#maison-agent-init-docs): tell coding agents in this repository how to build with Maison
- [maison schedule list](#maison-schedule-list): each schedule, its next run and its last result
- [maison schedule show](#maison-schedule-show): one schedule in full, with its recent runs
- [maison schedule runs](#maison-schedule-runs): a schedule's past runs and their outcomes
- [maison schedule run](#maison-schedule-run): run a schedule now
- [maison schedule rm](#maison-schedule-rm): remove a schedule
- [maison schedule digest](#maison-schedule-digest): what the schedules did in the last day
- [maison schedule add](#maison-schedule-add): add or change a schedule (needs a settings key)

### maison plugin

Renders, encodes and other work that splits across the pool.

```sh
maison plugin list
maison plugin run NAME [options]
maison plugin new NAME
maison plugin check [DIR]
```

Examples:

```sh
# the plugins, and where each can run
maison plugin list
# render 240 frames
maison plugin run blender --files scene.blend --frames 1-240
```

See also: `maison plugin list`, `maison plugin run`, `maison plugin new`, `maison plugin check`, [plugins.md](plugins.md).

### maison plugin list

The coordinator's plugins, their parameters and where they run.

```sh
maison plugin list [--json]
```

Examples:

```sh
# each plugin, how it splits, and why a worker can't run it
maison plugin list
```

Options:

- `--json`: print JSON instead of text. Its fields are stable.

See also: [plugins.md](plugins.md).

### maison plugin run

Run a plugin, split into pieces that go to free workers.

```sh
maison plugin run NAME [--param NAME=VALUE]... [--frames A-B | --items A,B | --files F...] [options]
```

Examples:

```sh
# render 240 frames
maison plugin run blender --files scene.blend --frames 1-240
# an encode, split by time
maison plugin run ffmpeg-encode --files talk.mov --param crf=23
# one piece per item, without waiting more than 50 s
maison plugin run sweep --items a,b,c --wait 50
```

Options:

- `--param NAME=VALUE`: a plugin parameter. Give it once per parameter.
- `--frames A-B`: a frame range, cut into pieces
- `--items A,B`: a list of items, one piece each
- `--files F`: files to send and work on. Unchanged files aren't sent again.
- `-o, --out DIR`: the folder the files go into. The default is NAME-out.
- `--wait SEC`: wait up to SEC seconds for it to finish. The default is to wait until it's done.
- `--json`: print JSON instead of text. Its fields are stable.

Advanced options:

- `--inputs DIR`: send this folder with the files
- `--from ID`: use the files that this job or group kept, and send none
- `--chunk N`: frames or items per piece
- `--worker W`: run on this worker only
- `--needs FACT`: a fact the worker must have, such as docker, linux or node=24. Give it more than once, or as a list.
- `--timeout SEC`: cancel a piece after SEC seconds
- `--no-download`: leave the outputs on the coordinator
- `-f, --force`: overwrite files that are already in the folder

Exit codes:

- 0: passed
- 1: a piece failed, named in the output
- 2: an error, or it passed but not all of its files were downloaded
- 3: still running, or its files are still coming

See also: `maison plugin list`, [plugins.md](plugins.md).

### maison plugin new

Start a plugin of your own, with a script that already works.

```sh
maison plugin new NAME
```

Examples:

```sh
# creates the folder contact-sheet with plugin.jsonc and run.py
maison plugin new contact-sheet
```

See also: `maison plugin check`, [plugins.md](plugins.md).

### maison plugin check

Say what a plugin does, or what to fix.

```sh
maison plugin check [DIR]
```

Examples:

```sh
# reads the folder; nothing is sent or run
maison plugin check contact-sheet
```

Exit codes:

- 0: ready
- 1: something to fix, named in the output

See also: `maison plugin new`, `maison plugin run`, [plugins.md](plugins.md).

### maison app

Open an app on several systems and look at it.

```sh
maison app open PROGRAM (--inputs DIR | --from ID) [options]
maison app do ID [STEP...] [options]
maison app close ID [-o DIR]
```

Examples:

```sh
# open Game from the folder out, and get a picture from each machine
maison app open Game --inputs out
# another picture, two seconds later
maison app do g-81c0d2aa17 "wait 2000" look
# close it, and put all pictures in shots
maison app close g-81c0d2aa17 -o shots
```

An app opens only where that machine's owner allows it in setup, nobody has used the mouse or keyboard for 5 minutes, and the pool asks for keys. It closes when someone comes back, when no step came for 10 minutes, and after an hour.

See also: `maison app open`, `maison app do`, `maison app close`, [helper.md](helper.md).

### maison app open

Open an app on each machine that allows it.

```sh
maison app open PROGRAM (--inputs DIR | --from ID) [options]
```

Examples:

```sh
# Game, Game.exe or Game.app in the folder out
maison app open Game --inputs out
# from the files that a run kept, each machine its own system's
maison app open Game --from g-81c0d2aa17
# a program that is on that machine already
maison app open D:/games/Game.exe --on office-pc
```

Options:

- `--inputs DIR`: the folder with the app. Its files are sent, and unchanged ones aren't sent again.
- `--from ID`: a job or group that kept the app's files with --artifacts
- `--os OS`: only on this system. Give it more than once. One of: `macos`, `windows`.
- `--on W`: only on this machine. Give it more than once, or as a list.
- `--arg A`: an argument for the app. Give it more than once.
- `-o, --out DIR`: the folder the files go into. The new pictures go there, and each full one beside it.
- `--wait SEC`: wait up to SEC seconds for it to finish. The default is 25.
- `--json`: print JSON instead of text. Its fields are stable.

An app opens only where that machine's owner allows it in setup, nobody has used the mouse or keyboard for 5 minutes, and the pool asks for keys. It closes when someone comes back, when no step came for 10 minutes, and after an hour.

Exit codes:

- 0: it's open on every machine that tried
- 1: it didn't open on one of them
- 2: it's open nowhere
- 3: still opening: the output ends with the command to keep waiting

See also: `maison app do`, `maison app close`, [helper.md](helper.md).

### maison app do

Take new pictures of an open app.

```sh
maison app do ID [STEP...] [options]
```

Examples:

```sh
# a picture of the front window from each machine
maison app do g-81c0d2aa17 look
# the window with that title, on one machine
maison app do g-81c0d2aa17 "look \"Save as\"" --on office-pc
# the last answer again, or wait for it
maison app do g-81c0d2aa17
```

Options:

- `--on W`: only on this machine. Give it more than once, or as a list.
- `-o, --out DIR`: the folder the files go into. The new pictures go there, and each full one beside it.
- `--wait SEC`: wait up to SEC seconds for it to finish. The default is 25.
- `--json`: print JSON instead of text. Its fields are stable.

The steps are look, look "TITLE" and wait MS. After the last step there's always a picture.

Exit codes:

- 0: each machine did the steps
- 1: a step failed on a machine, or the app ended there
- 2: the app isn't open, or the steps were refused
- 3: still at work: the output ends with the command to keep waiting

See also: `maison app close`, [helper.md](helper.md).

### maison app close

Close an open app on every machine.

```sh
maison app close ID [-o DIR]
```

Examples:

```sh
# all pictures of all steps go into shots
maison app close g-81c0d2aa17 -o shots
```

Options:

- `-o, --out DIR`: the folder the files go into. Without it, the pictures stay on the coordinator.
- `--json`: print JSON instead of text. Its fields are stable.

See also: [helper.md](helper.md).

### maison agent

AI coding agents on the pool: ask, review, patch, compete.

```sh
maison agent list
maison agent ask|review|patch TASK [options]
maison agent compete|pipeline TASK --test CMD [options]
maison agent init-docs [PATH]
```

Examples:

```sh
# which agents the pool has, and where
maison agent list
# your uncommitted changes, reviewed
maison agent review "check the error handling"
# a patch, tested, never applied
maison agent patch "fix the failing test" --test "npm test"
```

See also: `maison agent list`, `maison agent patch`, [sandbox.md](sandbox.md).

### maison agent list

Which coding agents the pool offers, and where.

```sh
maison agent list [--json]
```

Examples:

```sh
# each agent, its workers, and why one installed somewhere isn't offered
maison agent list
```

Options:

- `--json`: print JSON instead of text. Its fields are stable.

### maison agent ask

Ask a coding agent a question about this repository.

```sh
maison agent ask TASK [--agent A] [--path DIR] [options]
```

Examples:

```sh
# the answer comes back as text
maison agent ask "where are retries handled?"
# Codex, on one folder
maison agent ask "what does this module do?" --agent codex --path src/net
```

Options:

- `--agent A`: which agent. auto picks by your preferences, cost and quota. One of: `claude`, `codex`, `copilot`, `auto`.
- `--path DIR`: the folder in the repository. The default is the current folder.

Advanced options:

- `--model M`: the agent's model
- `--turns N`: stop the agent after N turns
- `--minutes N`: stop the agent after N minutes
- `--tokens N`: stop the agent after N tokens
- `--cost USD`: stop Claude Code once it has spent USD dollars
- `--credits N`: stop Copilot once it has used N credits
- `--worker W`: run on this worker only
- `--repo NAME`: the repository's name on the coordinator
- `--wait SEC`: wait up to SEC seconds for it to finish. The default is 25.

The agent works on a snapshot of the repository, in the sandbox, on a worker where it's installed and signed in.

Exit codes:

- 0: passed
- 1: failed: the build or the tests
- 2: an error: no worker can run it, the push was refused, it was cancelled, or it passed but not all of its files came into --out
- 3: still running: the output ends with the command to keep waiting

See also: `maison agent list`, `maison agent compete`, [sandbox.md](sandbox.md).

### maison agent review

Have a coding agent review a change.

```sh
maison agent review TASK [--agent A] [--path DIR] [options]
```

Examples:

```sh
# your uncommitted changes
maison agent review "check the error handling"
# a diff from a file
maison agent review "look for races" --diff change.diff
```

Options:

- `--agent A`: which agent. auto picks by your preferences, cost and quota. One of: `claude`, `codex`, `copilot`, `auto`.
- `--path DIR`: the folder in the repository. The default is the current folder.
- `--diff FILE`: the change to review. The default is your uncommitted changes. - reads standard input.

Advanced options:

- `--model M`: the agent's model
- `--turns N`: stop the agent after N turns
- `--minutes N`: stop the agent after N minutes
- `--tokens N`: stop the agent after N tokens
- `--cost USD`: stop Claude Code once it has spent USD dollars
- `--credits N`: stop Copilot once it has used N credits
- `--worker W`: run on this worker only
- `--repo NAME`: the repository's name on the coordinator
- `--wait SEC`: wait up to SEC seconds for it to finish. The default is 25.

The agent works on a snapshot of the repository, in the sandbox, on a worker where it's installed and signed in.

Exit codes:

- 0: passed
- 1: failed: the build or the tests
- 2: an error: no worker can run it, the push was refused, it was cancelled, or it passed but not all of its files came into --out
- 3: still running: the output ends with the command to keep waiting

See also: `maison agent list`, `maison agent compete`, [sandbox.md](sandbox.md).

### maison agent patch

Have a coding agent make a change, returned as a diff.

```sh
maison agent patch TASK [--agent A] [--path DIR] [options]
```

Examples:

```sh
# the diff, tested on its own copy
maison agent patch "fix the failing test" --test "npm test"
# Claude Code, at most 30 turns
maison agent patch "rename Foo to Bar" --agent claude --turns 30
```

Options:

- `--agent A`: which agent. auto picks by your preferences, cost and quota. One of: `claude`, `codex`, `copilot`, `auto`.
- `--path DIR`: the folder in the repository. The default is the current folder.
- `--test CMD`: run CMD on the patched copy
- `-o, --out DIR`: the folder the files go into. The default is maison-patch-ID.
- `--no-download`: leave the diff on the coordinator

Advanced options:

- `--model M`: the agent's model
- `--turns N`: stop the agent after N turns
- `--minutes N`: stop the agent after N minutes
- `--tokens N`: stop the agent after N tokens
- `--cost USD`: stop Claude Code once it has spent USD dollars
- `--credits N`: stop Copilot once it has used N credits
- `--worker W`: run on this worker only
- `--repo NAME`: the repository's name on the coordinator
- `--wait SEC`: wait up to SEC seconds for it to finish. The default is 25.

The agent works on a snapshot, in the sandbox. The diff is never applied to your checkout: read it, then git apply it.

Exit codes:

- 0: passed
- 1: failed: the build or the tests
- 2: an error: no worker can run it, the push was refused, it was cancelled, or it passed but not all of its files came into --out
- 3: still running: the output ends with the command to keep waiting

See also: `maison agent list`, `maison agent compete`, [sandbox.md](sandbox.md).

### maison agent compete

Several agents each make a patch; the passing ones are ranked.

```sh
maison agent compete TASK --test CMD [--agents A,B | --count N] [--path DIR] [options]
```

Examples:

```sh
# the best 2 agents the pool has
maison agent compete "fix the flaky test" --test "npm test"
# two named agents
maison agent compete "fix it" --test "make check" --agents claude,codex
```

Options:

- `--test CMD`: the command that says whether a patch works
- `--agents A,B`: which agents compete
- `--count N`: how many agents, picked for you. The default is 2.
- `--path DIR`: the folder in the repository. The default is the current folder.

Advanced options:

- `--turns N`: stop the agent after N turns
- `--minutes N`: stop the agent after N minutes
- `--tokens N`: stop the agent after N tokens
- `--cost USD`: stop Claude Code once it has spent USD dollars
- `--credits N`: stop Copilot once it has used N credits
- `--repo NAME`: the repository's name on the coordinator
- `--wait SEC`: wait up to SEC seconds for it to finish. The default is 25.

Each patch is tested on its own copy. Smaller patches rank first, and one that edits tests ranks as risky. Nothing is applied to your checkout.

Exit codes:

- 0: passed
- 1: failed: the build or the tests
- 2: an error: no worker can run it, the push was refused, it was cancelled, or it passed but not all of its files came into --out
- 3: still running: the output ends with the command to keep waiting

See also: [sandbox.md](sandbox.md).

### maison agent pipeline

One agent implements, the tests run, another reviews, repeat.

```sh
maison agent pipeline TASK --test CMD [--agent A] [--reviewer B] [--rounds N] [--path DIR] [options]
```

Examples:

```sh
# two rounds at most
maison agent pipeline "add retries to the client" --test "npm test"
# three rounds
maison agent pipeline "port to v2" --test "go test ./..." --reviewer claude --rounds 3
```

Options:

- `--test CMD`: the command that says whether a change works
- `--agent A`: the agent that writes the change. One of: `claude`, `codex`, `copilot`, `auto`.
- `--reviewer B`: the agent that reviews it. One of: `claude`, `codex`, `copilot`, `auto`.
- `--rounds N`: at most N rounds. The default is 2.
- `--path DIR`: the folder in the repository. The default is the current folder.

Advanced options:

- `--turns N`: stop the agent after N turns
- `--minutes N`: stop the agent after N minutes
- `--tokens N`: stop the agent after N tokens
- `--cost USD`: stop Claude Code once it has spent USD dollars
- `--credits N`: stop Copilot once it has used N credits
- `--repo NAME`: the repository's name on the coordinator
- `--wait SEC`: wait up to SEC seconds for it to finish. The default is 25.

Exit codes:

- 0: passed
- 1: failed: the build or the tests
- 2: an error: no worker can run it, the push was refused, it was cancelled, or it passed but not all of its files came into --out
- 3: still running: the output ends with the command to keep waiting

See also: [sandbox.md](sandbox.md).

### maison agent init-docs

Tell coding agents in this repository how to build with Maison.

```sh
maison agent init-docs [PATH] [--dry-run]
```

Examples:

```sh
# adds a block to AGENTS.md, CLAUDE.md and .github/copilot-instructions.md
maison agent init-docs
# which files it would change
maison agent init-docs --dry-run
```

Options:

- `--dry-run`: say what would happen, and change nothing

PATH defaults to the top of the git repository here. Running it again updates the block in place.

Formerly `maison init-agent-docs`, which still works until the next release.

See also: [agent-instructions.md](agent-instructions.md).

### maison schedule

Nightly and triggered runs.

```sh
maison schedule list|show|runs|run|add|rm|digest
```

Examples:

```sh
# every night
maison schedule add nightly --cron @nightly --repo app --command "npm test"
# each schedule, its next run and its last result
maison schedule list
```

See also: `maison schedule add`, [schedules.md](schedules.md).

### maison schedule list

Each schedule, its next run and its last result.

```sh
maison schedule list [--json]
```

Examples:

```sh
# one schedule per line
maison schedule list
```

Options:

- `--json`: print JSON instead of text. Its fields are stable.

See also: [schedules.md](schedules.md).

### maison schedule show

One schedule in full, with its recent runs.

```sh
maison schedule show NAME [--json]
```

Examples:

```sh
# its triggers, rules and runs
maison schedule show nightly
```

Options:

- `--json`: print JSON instead of text. Its fields are stable.

See also: [schedules.md](schedules.md).

### maison schedule runs

A schedule's past runs and their outcomes.

```sh
maison schedule runs NAME [--json]
```

Examples:

```sh
# one run per line
maison schedule runs nightly
```

Options:

- `--json`: print JSON instead of text. Its fields are stable.

See also: [schedules.md](schedules.md).

### maison schedule run

Run a schedule now.

```sh
maison schedule run NAME [--json]
```

Examples:

```sh
# now, or it says what it waits for
maison schedule run nightly
```

Options:

- `--json`: print JSON instead of text. Its fields are stable.

See also: [schedules.md](schedules.md).

### maison schedule rm

Remove a schedule.

```sh
maison schedule rm NAME [--yes]
```

Examples:

```sh
# its past runs go too
maison schedule rm nightly
```

Options:

- `-y, --yes`: don't ask first. Without a terminal, nothing asks.

At a terminal it asks first.

See also: [schedules.md](schedules.md).

### maison schedule digest

What the schedules did in the last day.

```sh
maison schedule digest [--hours N] [--json]
```

Examples:

```sh
# the last 24 hours
maison schedule digest
# the last 3 days
maison schedule digest --hours 72
```

Options:

- `--hours N`: how far back. The default is 24.
- `--json`: print JSON instead of text. Its fields are stable.

See also: [schedules.md](schedules.md).

### maison schedule add

Add or change a schedule (needs a settings key).

```sh
maison schedule add NAME (--cron EXPR | --poll MIN | --webhook)
    (--repo R | --url GIT_URL) (--command CMD | --plugin P) [options]
maison schedule add NAME --file SCHEDULE.jsonc
```

Examples:

```sh
# the latest push of app, every night
maison schedule add nightly --cron @nightly --repo app --command "npm test"
# each new commit on main
maison schedule add main --poll 10 --url https://github.com/you/app.git --command "make check"
# whenever its hook is called
maison schedule add package --webhook --repo app --command "npm run package"
```

Options:

- `--cron EXPR`: a cron time in the coordinator's local time, or @nightly
- `--poll MIN`: check the branch every MIN minutes and run on a new commit
- `--webhook`: run when POST /api/schedules/NAME/hook is called
- `--repo R`: the latest snapshot pushed for R
- `--url GIT_URL`: a branch the coordinator fetches. The repository must be trusted.
- `--command CMD`: the command to run
- `--plugin P`: a plugin to run instead of a command
- `--file FILE`: the whole schedule from a file

Advanced options:

- `--branch B`: the branch for --url. The default is main.
- `--token-secret S`: the secret holding a token for --url
- `--all-os`: run the command once on each OS
- `--same GLOB`: with --all-os: files that every system must write the same
- `--os OS`: run on this OS. One of: `macos`, `linux`, `windows`.
- `--needs FACT`: a fact the worker must have, such as docker, linux or node=24. Give it more than once, or as a list.
- `--worker W`: run on this worker only
- `--quiet HH:MM-HH:MM`: don't start a run in these hours
- `--idle MIN`: wait until nobody has used the workers for MIN minutes
- `--defer-max MIN`: give up on a run that has waited MIN minutes
- `--description TEXT`: a line saying what the schedule is for
- `--timeout SEC`: cancel a run after SEC seconds
- `--disabled`: add it switched off
- `--json`: print JSON instead of text. Its fields are stable.

A run waits while the workers it needs are busy with other programs.

See also: [schedules.md](schedules.md).

## The pool

The commands in this group:

- [maison worker](#maison-worker): list, forget and measure workers, and make join codes
- [maison models](#maison-models): the pool's local model servers, and which can answer now
- [maison discover](#maison-discover): look for coordinators on this network
- [maison worker list](#maison-worker-list): list the workers, with each one's state, OS and jobs running
- [maison worker forget](#maison-worker-forget): remove an offline worker from the pool
- [maison worker rebench](#maison-worker-rebench): measure a worker's CPU again, while it's idle
- [maison worker rescan](#maison-worker-rescan): make a worker check its tools again, without the benchmark
- [maison worker join-code](#maison-worker-join-code): a code a new worker joins the pool with (needs an owner key)
- [maison worker move-data](#maison-worker-move-data): move this worker's bulky folders to another disk
- [maison worker run](#maison-worker-run): start this machine's worker, as its service does
- [maison worker init](#maison-worker-init): write this machine's worker config and join a coordinator
- [maison worker detect](#maison-worker-detect): what this worker would report: its OS, tools and benchmark
- [maison worker hardware](#maison-worker-hardware): this machine's hardware, as its worker reports it

### maison worker list

List the workers, with each one's state, OS and jobs running.

```sh
maison worker list [--all] [--hardware] [--json]
maison workers [--all] [--hardware] [--json]
```

Examples:

```sh
# the online workers
maison workers
# CPU, disks, memory and GPUs of each
maison workers --hardware
# every fact, for scripts
maison workers --json
```

Options:

- `--all`: include offline workers
- `--hardware`: each worker's CPU, virtualization, disks, memory and GPUs
- `--json`: print JSON instead of text. Its fields are stable.

Also `maison workers`.

See also: `maison worker`, `maison models`.

### maison worker

List, forget and measure workers, and make join codes.

```sh
maison worker list|forget|rebench|rescan|join-code|move-data
maison worker run|init|detect|hardware
```

Examples:

```sh
# one line per worker
maison worker list
# a code a new worker joins with
maison worker join-code
# remove a worker that's gone
maison worker forget old-laptop
```

See also: `maison workers`.

### maison worker forget

Remove an offline worker from the pool.

```sh
maison worker forget ID [--yes] [--dry-run] [--json]
```

Examples:

```sh
# it can join again later
maison worker forget old-laptop
# whether it would be removed
maison worker forget old-laptop --dry-run
```

Options:

- `-y, --yes`: don't ask first. Without a terminal, nothing asks.
- `--dry-run`: say what would happen, and change nothing
- `--json`: print JSON instead of text. Its fields are stable.

At a terminal it asks first. A worker that's online can't be forgotten.

Formerly `maison forget-worker`, which still works until the next release.

### maison worker rebench

Measure a worker's CPU again, while it's idle.

```sh
maison worker rebench ID|all [--json]
```

Examples:

```sh
# one worker
maison worker rebench pc-1
# every online worker
maison worker rebench all
```

Options:

- `--json`: print JSON instead of text. Its fields are stable.

Formerly `maison rebench`, which still works until the next release.

### maison worker rescan

Make a worker check its tools again, without the benchmark.

```sh
maison worker rescan ID|all [--json]
```

Examples:

```sh
# after installing or updating a tool there
maison worker rescan pc-1
# every online worker
maison worker rescan all
```

Options:

- `--json`: print JSON instead of text. Its fields are stable.

A worker keeps what it found for a day and checks again when a tool's program changes on disk. Rescan makes it check now, ignoring what it kept. It waits for the worker to register again and lists the tools it found.

A worker that's running jobs checks once they finish. maison worker rebench also measures the CPU.

Exit codes:

- 0: every worker checked again, or will once its jobs finish
- 2: a worker isn't online, can't rescan, or didn't register again

See also: `maison worker rebench`.

### maison worker join-code

A code a new worker joins the pool with (needs an owner key).

```sh
maison worker join-code [--uses N] [--expires MIN] [--json]
```

Examples:

```sh
# one use, valid for 60 minutes
maison worker join-code
# five machines, within a day
maison worker join-code --uses 5 --expires 1440
```

Options:

- `--uses N`: how many workers can join with it. The default is 1.
- `--expires MIN`: minutes until it stops working. The default is 60.
- `--json`: print JSON instead of text. Its fields are stable.

The code alone goes to standard output. On the new machine: maison setup join --url URL --code CODE.

Formerly `maison join-code`, which still works until the next release.

See also: `maison setup join`.

### maison worker move-data

Move this worker's bulky folders to another disk.

```sh
maison worker move-data --to DIR [--dry-run] [--yes] [--wait-min N] [--no-measure]
```

Examples:

```sh
# what would move, and both disks' speed
maison worker move-data --to /mnt/big/maison --dry-run
# move them
maison worker move-data --to D:\maison
```

Options:

- `--to DIR`: the folder on the other disk
- `--dry-run`: show what would move, and move nothing
- `-y, --yes`: don't ask first. Without a terminal, nothing asks.

Advanced options:

- `--wait-min N`: wait up to N minutes for running jobs to end
- `--no-measure`: don't time the disks
- `--no-service`: don't stop and start the worker service

Run it on the worker's machine. Workspaces, clones, job folders and caches move, and warm workspaces stay warm. It refuses when DIR is too small. At a terminal it asks first.

Formerly `maison move-data`, which still works until the next release.

### maison models

The pool's local model servers, and which can answer now.

```sh
maison models [--json]
```

Examples:

```sh
# each server, its models, and what's loaded
maison models
```

Options:

- `--json`: print JSON instead of text. Its fields are stable.

Nothing loads a model to answer this.

See also: `maison proxy`.

### maison discover

Look for coordinators on this network.

```sh
maison discover [--times N] [--timeout SEC] [--json]
```

Examples:

```sh
# one try, 5 seconds
maison discover
# ten tries, to see whether mDNS is reliable here
maison discover --times 10
```

Options:

- `--times N`: try N times. The default is 1.
- `--timeout SEC`: wait SEC seconds each try. The default is 5.
- `--json`: print JSON instead of text. Its fields are stable.

It uses mDNS and ignores the saved address.

Exit codes:

- 0: every try found one
- 1: a try found none

See also: [networks.md](networks.md).

### maison worker run

Start this machine's worker, as its service does.

```sh
maison worker run
```

Examples:

```sh
# in the foreground, its log on the terminal
maison worker run
```

Its data folder is MAISON_HOME, and its coordinator is the one in the folder's worker.json.

### maison worker init

Write this machine's worker config and join a coordinator.

```sh
maison worker init --url URL --join CODE [--id ID] [--labels A,B] [--max-jobs N]
```

Examples:

```sh
# join with a code from maison worker join-code
maison worker init --url https://mac-mini:7878 --join 4F2K-9QXA
```

Options:

- `--url URL`: the coordinator's address
- `--join CODE`: a join code from the owner
- `--id ID`: the worker's name. The default is the machine's name.
- `--labels A,B`: labels that jobs can ask for
- `--max-jobs N`: how many jobs it runs at once. The default is a quarter of the cores.

Advanced options:

- `--fingerprint F`: the pool's key fingerprint, from its Access page. Needed when the pool was set up anew.
- `--token-file FILE`: a worker key in a file, instead of a join code

maison setup join does this and installs the service too.

### maison worker detect

What this worker would report: its OS, tools and benchmark.

```sh
maison worker detect [--fresh]
```

Examples:

```sh
# as JSON, without joining anything
maison worker detect
# check every toolchain and run the benchmark again
maison worker detect --fresh
```

Options:

- `--fresh`: check again instead of using what was found in the last day, and keep the new results

Answers from the last day are used while PATH and the programs are unchanged. It says so on standard error.

### maison worker hardware

This machine's hardware, as its worker reports it.

```sh
maison worker hardware [--measure] [--json]
```

Examples:

```sh
# CPU, memory, disks and GPUs
maison worker hardware
# with each disk's speed
maison worker hardware --measure
```

Options:

- `--measure`: time each disk too, a few seconds each
- `--json`: print JSON instead of text. Its fields are stable.

## Setup and admin

The commands in this group:

- [maison doctor](#maison-doctor): check this machine and the pool, and say what to fix
- [maison gpus](#maison-gpus): this machine's GPUs and what each one offers
- [maison config](#maison-config): show or save the coordinator's address, and a key from a file
- [maison keys](#maison-keys): list, create and revoke keys (needs an owner key)
- [maison secrets](#maison-secrets): named secrets that jobs get as environment variables
- [maison dashboard](#maison-dashboard): a one-time sign-in link for the dashboard
- [maison indicator](#maison-indicator): show the pool in the top bar, the menu bar or on the taskbar
- [maison proxy](#maison-proxy): a local /v1 server for OpenAI-compatible apps
- [maison completion](#maison-completion): tab completion for bash, zsh, fish or PowerShell
- [maison update](#maison-update): move this machine to another release, or back
- [maison version](#maison-version): this CLI's version and commit, or the coordinator's
- [maison keys list](#maison-keys-list): each key, its scopes and when it was last used
- [maison keys create](#maison-keys-create): make a key; it's printed once, alone on standard output
- [maison keys revoke](#maison-keys-revoke): revoke a key; it stops working within seconds
- [maison secrets list](#maison-secrets-list): the secrets' names and bindings, never their values
- [maison secrets set](#maison-secrets-set): add or change a secret, its value from a file or standard input
- [maison secrets rm](#maison-secrets-rm): delete a secret
- [maison dashboard link](#maison-dashboard-link): a one-time link that signs a browser in as this CLI's key
- [maison update list](#maison-update-list): the releases the coordinator keeps for machines to update to
- [maison update upload](#maison-update-upload): add a release you built to the coordinator (needs an owner key)
- [maison update rm](#maison-update-rm): remove a release from the coordinator (needs an owner key)

### maison gpus

This machine's GPUs and what each one offers.

```sh
maison gpus [--json | --raw] [--fresh]
```

Examples:

```sh
# each GPU, its memory, and its render and encode support
maison gpus
# read them again, after a driver update
maison gpus --fresh
# what was read, to attach to an issue
maison gpus --raw
```

Options:

- `--json`: print JSON instead of text. Its fields are stable.
- `--raw`: the raw output of each tool it asked, read now
- `--fresh`: check again instead of using what was found in the last day, and keep the new results

It reads this machine only, and sends nothing anywhere. A reading from the last day is used while the GPU tools are unchanged, and the output says so.

See also: [gpus.md](gpus.md).

### maison config

Show or save the coordinator's address, and a key from a file.

```sh
maison config [--url URL] [--token-file FILE | --token-stdin] [--json]
```

Examples:

```sh
# pins the coordinator's certificate
maison config --url https://mac-mini:7878
# with a key made elsewhere
maison config --url https://mac-mini:7878 --token-file key.txt
# what's saved now
maison config
```

Options:

- `--url URL`: the coordinator's address
- `--token-file FILE`: read the key from FILE. - is standard input
- `--json`: with no other option, print the saved address and key's name as JSON

Over HTTPS the key the coordinator's certificate presents is pinned now. Compare it with the dashboard's Access page. maison login does all this for you.

See also: `maison login`.

### maison keys

List, create and revoke keys (needs an owner key).

```sh
maison keys list
maison keys create NAME --scopes SCOPE[,SCOPE]
maison keys revoke ID|NAME
```

Examples:

```sh
# each key, its scopes and when it was last used
maison keys list
# a key for a CI job
maison keys create ci --scopes submit,read
```

Scopes: owner is everything; settings, submit and read are what they say; models is the /v1 gateway only; worker is for a worker.

See also: `maison login`.

### maison keys list

Each key, its scopes and when it was last used.

```sh
maison keys list [--json]
```

Examples:

```sh
# revoked keys too
maison keys list
```

Options:

- `--json`: print JSON instead of text. Its fields are stable.

### maison keys create

Make a key; it's printed once, alone on standard output.

```sh
maison keys create NAME --scopes SCOPE[,SCOPE] [--profile P]
```

Examples:

```sh
# for a CI job
maison keys create ci --scopes submit,read
# for an app that uses the /v1 gateway
maison keys create gateway --scopes models > key.txt
```

Options:

- `--scopes LIST`: what the key may do. Any of: `owner`, `settings`, `submit`, `read`, `models`, `worker`.

Advanced options:

- `--profile P`: a settings profile for the key

Keys are stored hashed, so a lost key can't be shown again. Revoke it and make another.

### maison keys revoke

Revoke a key; it stops working within seconds.

```sh
maison keys revoke ID|NAME [--yes]
```

Examples:

```sh
# by name
maison keys revoke ci
# by ID, without asking
maison keys revoke mk-4f1a --yes
```

Options:

- `-y, --yes`: don't ask first. Without a terminal, nothing asks.

At a terminal it asks first.

### maison secrets

Named secrets that jobs get as environment variables.

```sh
maison secrets list
maison secrets set NAME [--repos A,B] [--plugins P] [--workers W] [--keys K] < FILE
maison secrets rm NAME
```

Examples:

```sh
# app's jobs can ask for it
maison secrets set NPM_TOKEN --repos app < token.txt
# names and bindings, never the values
maison secrets list
```

A job gets a secret with --secret NAME when the secret is bound to its repository or plugin, and it was sent with the owner's key or one that the secret names. Logs and files show [secret] in its place.

### maison secrets list

The secrets' names and bindings, never their values.

```sh
maison secrets list [--json]
```

Examples:

```sh
# one per line
maison secrets list
```

Options:

- `--json`: print JSON instead of text. Its fields are stable.

### maison secrets set

Add or change a secret, its value from a file or standard input.

```sh
maison secrets set NAME [FILE|-] [--repos A,B] [--plugins P] [--workers W] [--keys K]
```

Examples:

```sh
# bound to one repository
maison secrets set NPM_TOKEN token.txt --repos app
# the value from standard input
maison secrets set NPM_TOKEN - --repos app < token.txt
# change where it may go, keeping the value
maison secrets set NPM_TOKEN --workers pc-1
# let these keys' jobs use it too
maison secrets set NPM_TOKEN --keys ci,ana-laptop
```

Options:

- `--repos A,B`: the repositories whose jobs may have it
- `--plugins P`: the plugins whose jobs may have it. A repository's own plugin is REPO/PLUGIN.
- `--workers W`: the workers it may go to. The default is any.
- `--keys K`: the keys whose jobs may have it, beside the owner's (names from maison keys list)

### maison secrets rm

Delete a secret.

```sh
maison secrets rm NAME [--yes]
```

Examples:

```sh
# jobs that ask for it then fail
maison secrets rm NPM_TOKEN
```

Options:

- `-y, --yes`: don't ask first. Without a terminal, nothing asks.

At a terminal it asks first.

### maison dashboard

A one-time sign-in link for the dashboard.

```sh
maison dashboard link
```

Examples:

```sh
# a link that signs a browser in as this key
maison dashboard link
```

### maison dashboard link

A one-time link that signs a browser in as this CLI's key.

```sh
maison dashboard link [--json]
```

Examples:

```sh
# valid for 5 minutes, once
maison dashboard link
```

Options:

- `--json`: print JSON instead of text. Its fields are stable.

Formerly `maison dashboard-link`, which still works until the next release.

### maison indicator

Show the pool in the top bar, the menu bar or on the taskbar.

```sh
maison indicator on
maison indicator off
maison indicator show
maison indicator setup
```

Examples:

```sh
# turn it on for this user, now and at each sign-in
maison indicator on
# turn it off and delete its settings
maison indicator off
# the pool and machine it is connected to
maison indicator show
# only write its settings, for an indicator you start yourself
maison indicator setup
```

Its settings hold this user's key. They go in the indicator's own folder, readable by this user only.

It takes GNOME 45 or newer, or Maison from the Mac or Windows installer. An update changes it to the new version.

See also: [indicators.md](indicators.md).

### maison proxy

A local /v1 server for OpenAI-compatible apps.

```sh
maison proxy [--port N]
```

Examples:

```sh
# point the app at http://127.0.0.1:11435/v1, with any API key
maison proxy
```

Options:

- `--port N`: the port on 127.0.0.1. The default is 11435.

It forwards to the coordinator over the pinned connection, with this machine's key. It runs until you stop it.

See also: `maison models`.

### maison completion

Tab completion for bash, zsh, fish or PowerShell.

```sh
maison completion SHELL
```

Examples:

```sh
# in ~/.bashrc
eval "$(maison completion bash)"
# in ~/.zshrc
eval "$(maison completion zsh)"
# for fish
maison completion fish > ~/.config/fish/completions/maison.fish
# in $PROFILE
maison completion powershell | Out-String | Invoke-Expression
```

It prints a script for the shell to load. The commands and options in it come from the same definitions as this help.

### maison doctor

Check this machine and the pool, and say what to fix.

```sh
maison doctor [--machine] [--data DIR] [--json]
```

Examples:

```sh
# this machine, then the pool its coordinator sees
maison doctor
# this machine only
maison doctor --machine
```

Options:

- `--machine`: check this machine only, not the pool
- `--json`: print JSON instead of text. Its fields are stable.

Advanced options:

- `--data DIR`: the data folder of this machine's services. The default is the usual one.

On this machine it checks Node, the installed files, the config files, free space, the services and the logs, and whether the coordinator sees its worker. In the pool it checks the coordinator's storage and clock, each worker, workers whose recent jobs mostly ended in error (online isn't the same as working), and jobs that have waited a long time.

It only reads: it changes no file, service or setting. Problems come first, each with what to do.

Exit codes:

- 1: it found a problem to fix (a check to look at alone exits 0)

See also: `maison setup status`, `maison report-bundle`.

### maison update

Move this machine to another release, or back.

```sh
maison update [RELEASE] [--check] [--timeout SEC] [--data DIR] [--json]
maison update --rollback
maison update list|upload|rm
```

Examples:

```sh
# to the release the coordinator runs
maison update
# to a release by its tag, version, id or commit
maison update v0.3.0
# say what it would do, and change nothing
maison update --check
# back to the version before
maison update --rollback
```

Options:

- `--check`: say which release it would install and which services it would restart, and change nothing
- `--rollback`: go back to the version that ran before the last update
- `--timeout SEC`: how long each service has to come up on the new release before it goes back. The default is 300.
- `--json`: print JSON instead of text. Its fields are stable.

Advanced options:

- `--data DIR`: the data folder of this machine's services. The default is the usual one.

It downloads the release from the coordinator, checks it against its manifest and unpacks it beside the version in use, or in a folder of this user's when an installer put Maison here. Then it restarts this machine's Maison services, and waits until they run the new commit. If one doesn't, it goes back.

Run it as the user the services run as. It needs no sudo or administrator. A git checkout is updated with git instead: see docs/checkout.md.

Exit codes:

- 1: the update ran and a service didn't come up on the new release, so it went back to the one before
- 2: it couldn't be done, and nothing changed: a git checkout, no such release, a release that doesn't match its manifest, or the coordinator unreachable

See also: `maison update list`, `maison setup status`, [updating.md](updating.md).

### maison update list

The releases the coordinator keeps for machines to update to.

```sh
maison update list [--json]
```

Examples:

```sh
# newest first, and which one the coordinator runs
maison update list
```

Options:

- `--json`: print JSON instead of text. Its fields are stable.

A release is named by its version and commit, such as 0.2.0-3650cd5. Every machine runs what is here, so adding or removing one needs an owner's key.

See also: [updating.md](updating.md).

### maison update upload

Add a release you built to the coordinator (needs an owner key).

```sh
maison update upload [DIR] [--json]
```

Examples:

```sh
# after scripts/release/build.mjs and index.mjs wrote ./release
maison update upload release
```

Options:

- `--json`: print JSON instead of text. Its fields are stable.

DIR has the release.json that scripts/release/index.mjs writes, and the archives it names. The coordinator checks each archive's SHA-256 against it. The default DIR is ./release.

### maison update rm

Remove a release from the coordinator (needs an owner key).

```sh
maison update rm RELEASE [--yes]
```

Examples:

```sh
# machines can't update to it after this
maison update rm 0.2.0-3650cd5
```

Options:

- `-y, --yes`: don't ask first. Without a terminal, nothing asks.

At a terminal it asks first. Machines that run it keep running it.

### maison version

This CLI's version and commit, or the coordinator's.

```sh
maison version [--changes | --coordinator] [--json]
maison --version
```

Examples:

```sh
# this CLI
maison version
# what is new since the version it replaced
maison version --changes
# the coordinator it talks to
maison version --coordinator
```

Options:

- `--changes`: the version it replaced, and what changed since
- `--coordinator`: the coordinator's version instead
- `--json`: print JSON instead of text. Its fields are stable.

## Plumbing

The commands in this group:

- [maison report-bundle](#maison-report-bundle): one file for a bug report, with secrets and names taken out
- [maison push](#maison-push): upload a snapshot of this repository and print its bundle ID
- [maison submit](#maison-submit): submit a job for a pushed snapshot
- [maison mcp](#maison-mcp): Maison's MCP server over standard input and output, for coding agents
- [maison token](#maison-token): print the saved key
- [maison whoami](#maison-whoami): which key this CLI uses, and what it may do
- [maison coordinator](#maison-coordinator): this machine's coordinator program: run, init, backup and more
- [maison helper](#maison-helper): this machine's helper program, for agent sessions
- [maison coordinator run](#maison-coordinator-run): start the coordinator, as its service does
- [maison coordinator init](#maison-coordinator-init): make this machine a coordinator by writing its config
- [maison coordinator reset-owner](#maison-coordinator-reset-owner): end the owner's sessions and write a new one-time setup link
- [maison coordinator switch-over](#maison-coordinator-switch-over): turn keys on for a pool that runs without them
- [maison coordinator print-token](#maison-coordinator-print-token): print the enrollment or client token from the config
- [maison coordinator backup](#maison-coordinator-backup): back up the coordinator's database and config to a file
- [maison coordinator restore](#maison-coordinator-restore): restore a backup into a new, empty install
- [maison helper init](#maison-helper-init): write this machine's helper config and pair it with a coordinator
- [maison helper run](#maison-helper-run): run the helper, and restart it when it stops or Maison updates
- [maison helper serve](#maison-helper-serve): the helper itself, with nothing to restart it
- [maison helper install](#maison-helper-install): start the helper when you log in
- [maison helper uninstall](#maison-helper-uninstall): stop starting the helper when you log in
- [maison helper status](#maison-helper-status): whether the helper runs, and its coordinator and features
- [maison helper hooks](#maison-helper-hooks): add or remove the hooks that report agent sessions
- [maison helper hook](#maison-helper-hook): what an agent's hook runs; not for typing
- [maison helper version](#maison-helper-version): the helper's version and commit
- [maison coordinator key](#maison-coordinator-key): keys, on the coordinator's own machine, without a key
- [maison coordinator key list](#maison-coordinator-key-list): each key, its scopes and when it was last used
- [maison coordinator key create](#maison-coordinator-key-create): make a key; it's printed once, alone on standard output
- [maison coordinator key revoke](#maison-coordinator-key-revoke): revoke a key; it stops working within seconds

### maison report-bundle

One file for a bug report, with secrets and names taken out.

```sh
maison report-bundle [--out FILE] [--lines N] [--machine] [--data DIR]
```

Examples:

```sh
# writes maison-report-<date>.tar.gz here
maison report-bundle
# somewhere else, with less of each log
maison report-bundle -o /tmp/report.tar.gz --lines 500
```

Options:

- `-o, --out FILE`: where to write it. The default is maison-report-<date>.tar.gz in this folder.
- `--lines N`: how many of the last lines of each log to include. The default is 2000.
- `--machine`: this machine only: don't ask the coordinator about the pool

Advanced options:

- `--data DIR`: the data folder of this machine's services. The default is the usual one.

It has the versions, maison doctor's checks, the config files and the end of each log. Secrets and keys, this machine's name, the user, worker names, the coordinator's address, private paths and IP and email addresses are replaced first.

That is done as well as it can be: read the files before you send them. It only reads, and writes nothing but the bundle.

Exit codes:

- 2: it couldn't write the bundle

See also: `maison doctor`.

### maison push

Upload a snapshot of this repository and print its bundle ID.

```sh
maison push [--repo NAME] [--full] [--json]
```

Examples:

```sh
# for a script that submits jobs itself
maison push --json
```

Options:

- `--repo NAME`: the repository's name on the coordinator
- `--full`: upload the whole snapshot, even what the coordinator already has
- `--json`: print JSON instead of text. Its fields are stable.

See also: `maison submit`, `maison run`.

### maison submit

Submit a job for a pushed snapshot.

```sh
maison submit --bundle ID --type T --action A [options]
```

Examples:

```sh
# and wait for it
maison submit --bundle b-1c2d3e --type node --action test --wait 50
```

Options:

- `--bundle ID`: the bundle ID that maison push printed
- `--type T`: the kind of project, such as node or dotnet
- `--action A`: build, test or run
- `--wait SEC`: wait up to SEC seconds for it to finish
- `--json`: print JSON instead of text. Its fields are stable.

Advanced options:

- `--ref REF`: as for maison run
- `--repo NAME`: as for maison run
- `--command CMD`: as for maison run
- `--arg A`: as for maison run
- `--cwd DIR`: as for maison run
- `--timeout SEC`: as for maison run
- `--os OS`: as for maison run
- `--worker W`: as for maison run
- `--version V`: as for maison run
- `--label L`: as for maison run
- `--artifacts GLOB`: as for maison run
- `--secret NAME`: as for maison run
- `--clean`: as for maison run
- `--keep-on-failure`: as for maison run
- `--sandbox`: as for maison run

Exit codes:

- 0: passed
- 1: failed: the build or the tests
- 2: an error: no worker can run it, the push was refused, it was cancelled, or it passed but not all of its files came into --out
- 3: still running: the output ends with the command to keep waiting

See also: `maison push`, `maison run`.

### maison mcp

Maison's MCP server over standard input and output, for coding agents.

```sh
maison mcp [--profile P]
```

Examples:

```sh
# add it to Claude Code by hand
claude mcp add maison -- maison mcp
```

Advanced options:

- `--profile P`: a settings profile

maison setup AGENT adds it to an AI app for you, such as claude, codex, grok or antigravity. It uses the key maison login saved.

See also: `maison setup`, [mcp.md](mcp.md).

### maison token

Print the saved key.

```sh
maison token
```

Examples:

```sh
# the key in a file, for a script or another tool
maison token > key.txt
```

### maison whoami

Which key this CLI uses, and what it may do.

```sh
maison whoami [--json]
```

Examples:

```sh
# the key's name and scopes
maison whoami
```

Options:

- `--json`: print JSON instead of text. Its fields are stable.

### maison coordinator

This machine's coordinator program: run, init, backup and more.

```sh
maison coordinator COMMAND
```

Examples:

```sh
# a backup of the coordinator's data
maison coordinator backup pool.mbak
# a new one-time setup link for the dashboard
maison coordinator reset-owner
```

### maison helper

This machine's helper program, for agent sessions.

```sh
maison helper COMMAND
```

Examples:

```sh
# whether the helper runs, and its coordinator
maison helper status
```

See also: [helper.md](helper.md).

### maison coordinator run

Start the coordinator, as its service does.

```sh
maison coordinator run
```

Examples:

```sh
# in the foreground, its log on the terminal
maison coordinator run
```

Its data folder is MAISON_HOME. It refuses to start in a data folder that belongs to a worker.

### maison coordinator init

Make this machine a coordinator by writing its config.

```sh
maison coordinator init [--port N]
```

Examples:

```sh
# on port 7878
maison coordinator init
# on another port
maison coordinator init --port 8443
```

Options:

- `--port N`: the port it listens on. The default is 7878.

maison setup coordinator does this and installs the service too. Use init alone for a coordinator you start yourself.

### maison coordinator reset-owner

End the owner's sessions and write a new one-time setup link.

```sh
maison coordinator reset-owner
```

Examples:

```sh
# when the owner can't sign in any more
maison coordinator reset-owner
```

Run it on the coordinator's machine. The link is in the data folder's config folder.

### maison coordinator switch-over

Turn keys on for a pool that runs without them.

```sh
maison coordinator switch-over start [--hours N]
maison coordinator switch-over finish|abort
```

Examples:

```sh
# machines without a key work for 24 more hours
maison coordinator switch-over start
# from now on, every request needs a key
maison coordinator switch-over finish
```

Options:

- `--hours N`: how long machines without a key keep working. The default is 24.

### maison coordinator print-token

Print the enrollment or client token from the config.

```sh
maison coordinator print-token enrollment|client
```

Examples:

```sh
# into a file, not onto the screen
maison coordinator print-token client > key.txt
```

These are the tokens of a pool from before keys. A new pool uses maison login and join codes.

### maison coordinator backup

Back up the coordinator's database and config to a file.

```sh
maison coordinator backup FILE [--with-assets] [--with-artifacts] [--passphrase-file F]
```

Examples:

```sh
# the database and config
maison coordinator backup pool.mbak
# everything it keeps
maison coordinator backup all.mbak --with-assets --with-artifacts
```

Options:

- `--with-assets`: add the asset store: models, tools and plugin files
- `--with-artifacts`: add the files that jobs kept
- `--passphrase-file F`: encrypt the backup with the passphrase in F

### maison coordinator restore

Restore a backup into a new, empty install.

```sh
maison coordinator restore FILE [--public-url URL] [--passphrase-file F]
```

Examples:

```sh
# into an empty data folder
maison coordinator restore pool.mbak
```

Options:

- `--public-url URL`: the address machines reach it at, when that changed
- `--passphrase-file F`: the passphrase the backup was made with

It refuses a data folder that already has a coordinator in it.

### maison helper init

Write this machine's helper config and pair it with a coordinator.

```sh
maison helper init [--url URL] [--join CODE] [--machine WORKER]
```

Examples:

```sh
# pair with a join code
maison helper init --url https://mac-mini:7878 --join 4F2K-9QXA
```

Options:

- `--url URL`: the coordinator's address
- `--join CODE`: a join code from the owner
- `--machine WORKER`: the worker on this machine that it belongs with

Advanced options:

- `--fingerprint F`: the pool's key fingerprint, from its Access page. Needed when the pool was set up anew.
- `--id ID`: the helper's name. The default is your user name on this machine.

Every feature starts turned off. Turn them on in the helper's config file, which docs/helper.md describes.

See also: [helper.md](helper.md).

### maison helper run

Run the helper, and restart it when it stops or Maison updates.

```sh
maison helper run [--console]
```

Examples:

```sh
# its log on the terminal too
maison helper run --console
```

Options:

- `--console`: write the log to the terminal as well as the log file

Advanced options:

- `--home DIR`: the helper's folder, when it isn't the usual one
- `--url URL`: the coordinator's address, instead of the config's

See also: [helper.md](helper.md).

### maison helper serve

The helper itself, with nothing to restart it.

```sh
maison helper serve
```

Examples:

```sh
# for testing; helper run is what keeps it going
maison helper serve
```

See also: [helper.md](helper.md).

### maison helper install

Start the helper when you log in.

```sh
maison helper install [--name N] [--dry-run]
```

Examples:

```sh
# a login item for this user
maison helper install
# what it would add
maison helper install --dry-run
```

Options:

- `--name N`: the login item's name, for a second helper
- `--dry-run`: say what would happen, and change nothing

See also: [helper.md](helper.md).

### maison helper uninstall

Stop starting the helper when you log in.

```sh
maison helper uninstall [--name N]
```

Examples:

```sh
# removes the login item
maison helper uninstall
```

Options:

- `--name N`: the login item's name, for a second helper

See also: [helper.md](helper.md).

### maison helper status

Whether the helper runs, and its coordinator and features.

```sh
maison helper status [--json]
```

Examples:

```sh
# one line each
maison helper status
```

Options:

- `--json`: print whether it is installed and running, as JSON

See also: [helper.md](helper.md).

### maison helper hooks

Add or remove the hooks that report agent sessions.

```sh
maison helper hooks install|remove [--settings FILE]
```

Examples:

```sh
# in ~/.claude/settings.json
maison helper hooks install
```

Options:

- `--settings FILE`: the agent's settings file, when it isn't the usual one

See also: [helper.md](helper.md).

### maison helper hook

What an agent's hook runs; not for typing.

```sh
maison helper hook
```

Examples:

```sh
# reads the hook's event from standard input
maison helper hook
```

See also: [helper.md](helper.md).

### maison helper version

The helper's version and commit.

```sh
maison helper version
```

Examples:

```sh
# such as 0.2.0+c5e1567
maison helper version
```

### maison coordinator key

Keys, on the coordinator's own machine, without a key.

```sh
maison coordinator key list
maison coordinator key create NAME --scopes SCOPE[,SCOPE]
maison coordinator key revoke ID|NAME
```

Examples:

```sh
# each key, its scopes and when it was last used
maison coordinator key list
# a key for a CI job
maison coordinator key create ci --scopes submit,read
```

On the coordinator's machine, without a key. From another machine, use maison keys with an owner's key.

Scopes: owner is everything; settings, submit and read are what they say; models is the /v1 gateway only; worker is for a worker.

See also: `maison keys`.

### maison coordinator key list

Each key, its scopes and when it was last used.

```sh
maison coordinator key list [--json]
```

Examples:

```sh
# revoked keys too
maison coordinator key list
```

Options:

- `--json`: print JSON instead of text. Its fields are stable.

On the coordinator's machine, without a key. From another machine, use maison keys with an owner's key.

See also: `maison keys list`.

### maison coordinator key create

Make a key; it's printed once, alone on standard output.

```sh
maison coordinator key create NAME --scopes SCOPE[,SCOPE] [--profile P]
```

Examples:

```sh
# for a CI job
maison coordinator key create ci --scopes submit,read
# for an app that uses the /v1 gateway
maison coordinator key create gateway --scopes models > key.txt
```

Options:

- `--scopes LIST`: what the key may do. Any of: `owner`, `settings`, `submit`, `read`, `models`, `worker`.

Advanced options:

- `--profile P`: a settings profile for the key

On the coordinator's machine, without a key. From another machine, use maison keys with an owner's key.

Keys are stored hashed, so a lost key can't be shown again. Revoke it and make another.

See also: `maison keys create`.

### maison coordinator key revoke

Revoke a key; it stops working within seconds.

```sh
maison coordinator key revoke ID|NAME [--yes]
```

Examples:

```sh
# by name
maison coordinator key revoke ci
# by ID, without asking
maison coordinator key revoke mk-4f1a --yes
```

Options:

- `-y, --yes`: don't ask first. Without a terminal, nothing asks.

On the coordinator's machine, without a key. From another machine, use maison keys with an owner's key.

At a terminal it asks first.

See also: `maison keys revoke`.
