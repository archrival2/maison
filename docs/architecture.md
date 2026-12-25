# How Maison works

This page is for anyone who wants to know what runs where in a Maison pool. After reading it, you know what the
coordinator and the workers do and how the scheduler picks a worker. You also know how your code reaches that
worker, and why the second run of a job is faster than the first.

Maison sends builds, tests and other jobs from any machine to a pool of your own macOS, Linux and Windows machines.
People send jobs with the `maison` CLI, and coding agents such as Claude Code send them through MCP tools. Maison
has build adapters for .NET, Node, Go, Rust, Python, Java, CMake, Swift and Godot, and it runs any shell command.

## The parts

A pool has one coordinator and any number of workers. The coordinator is the machine that hands out jobs, and it
should be always on. A worker is a machine that runs jobs. One machine can be both.

```
 maison CLI --- HTTPS: push, run, logs ---+
                                          v
 coding agent -- MCP at /mcp ------> coordinator :7878 <-- WebSocket /ws -- worker (macOS)
                                     scheduler         <-- WebSocket /ws -- worker (Linux)
                                     SQLite, repos     <-- WebSocket /ws -- worker (Windows)
                                     dashboard, mDNS
```

Each worker opens a WebSocket to the coordinator. The coordinator sends jobs down that socket, and the worker
streams logs and results back. Workers fetch code bundles and inputs over HTTPS.

## The coordinator

The coordinator (`packages/coordinator`) is a single long-running Node process. It serves these things on one port,
7878 by default:

- the MCP server at `/mcp` (Streamable HTTP, stateless), which every coding agent session connects to;
- the worker WebSocket at `/ws`;
- a REST API for the CLI at `/api/...`;
- the dashboard;
- the scheduler, described below;
- a SQLite database (Node's built-in `node:sqlite`) for workers, jobs, logs paged by line, and each repository's
  duration history;
- a store of pushed commits, one bare git repository per repository.

New installs require a key for every request and serve HTTPS with the coordinator's own certificates. See
[keys, sign-in and HTTPS](access.md).

The coordinator advertises itself on the local network with Bonjour (mDNS) as `_maison._tcp`, along with the
`publicUrl` in its config. On macOS it uses the system's own `dns-sd`. Workers and CLIs that have no address set
find it this way: see [networks](networks.md).

## The scheduler

The scheduler first filters workers by what the job asks for. It checks the toolchain type and version, the action, the
OS and CPU architecture, labels, memory, `needs` facts and health. [Job reference](job-reference.md#facts-and-needs)
explains facts and `needs`.

Among the workers that match, it picks the one with the earliest expected finish. The expected finish is the wait for
a free slot plus the expected duration. On a busy worker, the wait is the expected end of its running jobs. The
duration is multiplied by 1 + 0.5 × how busy the machine is, from its slots in use or its CPU load. A job waits
for a busy worker only when that worker is clearly sooner, by 25 % and 1 second, and none of its running jobs has
overrun its estimate.

When every machine is busy, waiting jobs take turns. The next free slot goes to the job with the fewest pieces running,
and among those to the oldest. A small job sent after a big split waits for one of its pieces, not for the whole split.
Two splits share the machines.

The expected duration comes from passed runs of the same job in the last 14 days. The same job means the same
repository, type, action, command, arguments and folder. Warm runs, in a reused workspace, and cold runs, in a new or
cleaned workspace or a fresh checkout, are counted apart. The estimate is the median of the worker's last 5 runs,
blended with other workers' runs scaled by their benchmark scores. A worker that already has a workspace for the
repository is expected to run warm, so one slow first run doesn't mark it as slow. Failed runs don't count.

The job's log says why it went where it did:

```
assigned to pc-2: expected 3.1 s (warm), pc-1 expected 7.9 s (warm),
  laptop busy (free in ~12 s, then 9.0 s warm)
```

The log has that on one line.

## The workers

A worker (`packages/worker`) connects out to the coordinator, so a worker machine needs no open port.

At start, the worker finds its toolchains with the build adapters in `plugins/adapters/`. The built-in ones are cmake,
dotnet, go, godot, java, node (npm, pnpm, yarn or bun), python with pytest, rust (cargo) and swift. The owner can add
more: see [writing a build adapter](adapters.md). The worker also reports git, its OS, its disks and its hardware, and
runs a CPU benchmark of about 1.5 seconds. Then it registers and sends a heartbeat every 10 seconds with its CPU load,
memory, disk space, running jobs and health. When the connection drops, it reconnects with exponential backoff.

Each job runs in its own checkout, usually a warm workspace (below). Output streams to the coordinator as it comes.
At the end the worker counts passed, failed and skipped tests and picks out the first failures. It reads TRX files
or the console output of dotnet test, node:test, Jest, Vitest, Mocha, pytest, cargo and go test, and it also picks
out compiler errors. The worker runs at most `maxConcurrentJobs` jobs at once, enforces job timeouts and kills the
whole process tree when a job is cancelled.

The CLI (`packages/cli`) pushes code and submits and follows jobs. The `shared` package (`packages/shared`) has the
zod schemas for the wire protocol and the config and path helpers.

## How code gets to workers

The coordinator can't see your working tree, so `maison push` sends it a snapshot. `maison run` pushes first. These
are the steps:

1. The CLI copies the repository's index to a temporary file and runs `git add -A` and `git write-tree` against the
   copy. It then makes a snapshot commit with `git commit-tree`, whose parent is HEAD. The snapshot holds HEAD plus
   your uncommitted and untracked changes. Your branch, index and working tree don't change. The snapshot has a fixed
   author and date, so the same changes always give the same commit, and a repeat push uploads nothing.
2. If the coordinator already has that commit, from an earlier push or as an ancestor of one, the CLI only registers
   it. Otherwise it asks which commits of this repository the coordinator holds, and it uploads a git bundle without
   the ones it also has locally. Usually that is a small delta. The CLI uses a temporary ref of its own under
   `refs/maison/` and deletes it afterwards.
3. The coordinator fetches the bundle into its bare repository for that repository, `coordinator/repos/<repo>.git`
   in its data folder. The fetch checks the bundle. Then the coordinator deletes the uploaded file.
4. A worker that doesn't have the commit tells the coordinator which commits it has. It gets back one bundle with
   exactly the missing ones and fetches it into its warm bare clone, `worker/repos/<repo>.git`. Then it checks the
   commit out into a warm workspace.

Package caches for NuGet, npm, pnpm, yarn, Go and pip are shared across jobs, so restores and installs stay warm.
[Job reference](job-reference.md#what-is-sent) has the size limit on a push.

## Warm workspaces

Each worker keeps one checkout per repository and job slot at a fixed path, `worker/ws/<repo>/<n>` in its work
folder, and reuses it job after job. This is what a warm workspace does:

- `git checkout --force --detach <commit>` rewrites only the files that changed, so MSBuild, tsc and cargo see
  everything else as up to date. Then `git clean -ffd` removes untracked files and keeps ignored ones, so `bin/`,
  `obj/`, `node_modules/` and `target/` stay.
- The Node install step is skipped when nothing it depends on changed. The install command, the lockfile,
  `package.json`, patches, `.npmrc` and the Node version are hashed into a marker that the last install left in
  `node_modules`. The project's own `postinstall` and `prepare` scripts still run.
- .NET jobs keep MSBuild nodes running between builds, as on a developer's machine. `"dotnetNodeReuse": false` in
  `worker.json` turns that off. Gradle's daemon is kept the same way. Fresh checkouts keep neither. On Windows they end
  when the worker stops.
- Any other program that a job leaves running ends with the job, and the job's log names it. On macOS and Linux, a
  script keeps one by starting it without `MAISON_JOB_ID`: `MAISON_JOB_ID= ./server &`. On Windows, start it as a
  scheduled task. There, a program can be missed when it was started in a worker's first seconds, or asked Windows to
  be independent, and the one that started it ended within a few seconds.
- Build and test jobs don't stamp the git commit into assemblies (`EnableSourceControlManagerQueries=false`,
  `EnableSourceLink=false`). Every push is a new snapshot commit, and the stamp would make every project rebuild.
  `publish` and `pack` jobs keep the stamp.

A job runs in a clean or fresh checkout in these cases:

- `maison run --clean`, or `clean: true` in the MCP `run` and `submit_job` tools, starts from a clean workspace
  (`git clean -ffdx`).
- A workspace whose last job was cancelled or timed out is cleaned before the next job.
- So is one that holds another project's files, when two projects have the same name. The worker tells them apart by
  their first commit.
- When every slot for a repository is busy, or git can't update a workspace because a file is held open on Windows,
  the job runs in a fresh `git worktree`.
- `"warmWorkspaces": false` in `worker.json`, or `MAISON_WARM_WORKSPACES=0`, turns reuse off.

A job's view says which kind it ran in: `workspace: warm`, `clean` or `fresh`.

To check warm runs against clean ones, `scripts/warm-check.mjs` runs alternating edits both ways against the pool
and compares the verdicts. `scripts/bench-roundtrip.mjs` measures round trips.

## Line endings and long paths

Snapshots are checked out exactly as committed, on every OS. Workers run git with `core.autocrlf=false` whatever
the machine's own git config says. Git for Windows defaults to `true`, which would turn LF into CRLF. So golden
files, shell scripts and linters see the same bytes on Windows as on macOS and Linux. A repository's own
`.gitattributes` still applies, such as `*.bat text eol=crlf` or `* text=auto`, as it would on a developer's
machine.

Git runs with `core.longpaths=true`, and the worker removes job folders and workspaces through the `\\?\` form of
their path. Files deeper than 260 characters check out, build and get cleaned up. Windows also needs long paths
turned on for programs (`LongPathsEnabled` = 1): see the [Windows notes](install-reference.md#windows-notes). The worker
reports the setting as the `longpaths` fact.
