# Job reference

This page is for anyone who wants the details behind [Running jobs](jobs.md). It says what a job can ask of a machine,
what runs by default, how work is split and what the limits are. It also has the requests for the API.

Two words come up in settings files and messages. The **coordinator** is the machine that runs the pool and hands out
jobs. A **worker** is a machine that runs them.

## Facts and needs

Each worker reports flat facts. These are built in:

- `os`, `arch`, `cores` and `memorymb`;
- each toolchain with its versions, such as `dotnet=8.0.404 10.0.100`, `node=24.24.0` and `npm`;
- each label, as `label=true`;
- `git`;
- `casesensitive`, which says whether the work folder's file system is case-sensitive;
- on Windows, `longpaths`;
- the hardware facts listed under [hardware details](#hardware-details).

More facts come from probes in `worker.json`, with no code change. Restart the worker after editing them:

```json
"probes": [
  { "fact": "xcode", "command": "xcodebuild -version", "regex": "Xcode (\\S+)" },
  { "fact": "docker", "command": "docker info" }
]
```

A probe's fact is the regex's first group, or its whole match, in the command's output. With no regex, the fact is
`true` when the command exits 0. No match, a failure or a timeout means no fact. The timeout is `timeoutSec`, 15
seconds by default. The worker's log says what each probe found, and `maison worker list --json` lists each
worker's `facts`.

A job's `needs` lists facts the worker must have. Give it with `--needs` on the CLI, `needs` in the MCP `run` tool
or `requirements.needs` in the API. Each entry has one of these forms:

- `name`: the fact is present and not `false`. An OS family such as `linux` means `os=linux`.
- `name=value`: the values are equal, ignoring case. A version prefix matches, so `xcode=16` matches 16.2.
- `name>=version`: compared as numbers, so 16.10 is greater than 16.2.

A fact with several values matches if any of them does. A `needs` that no registered worker meets is refused at
once. The message names the entry and what the closest workers have:

```
no worker meets "xcode>=16". Closest: mac-mini has xcode=15.4; ...
```

## Hardware details

Each worker also reports its hardware. It reads the details at start with the OS's own tools, without admin rights:

- the CPU: vendor, model, cores and threads, the kinds of cores on Apple silicon, clocks where the OS gives them,
  and instruction-set features;
- virtualization: VT-x or AMD-V, IOMMU, nested guests, Hyper-V, KVM that its jobs can use, Apple's Virtualization
  framework, and whether the worker itself runs in a VM or WSL;
- the disks under its data and work folders: NVMe, SATA SSD, HDD, USB, network or virtual, their size and free
  space, and a short measured speed;
- memory, with its type and speed on Windows and macOS.

A worker never reads serial numbers, MAC addresses or UUIDs.

These hardware facts work in `needs`, with the same forms as above:

| Fact | Example | Values |
|---|---|---|
| `cpu.<feature>` | `cpu.avx2`, `cpu.avx512f`, `cpu.amx`, `cpu.neon`, `cpu.sve` | listed below |
| `cpu.vendor` | `cpu.vendor=amd` | intel, amd, apple, arm |
| `cpu.gen` | `cpu.gen=m4` | Apple silicon |
| `virt.hw`, `virt.iommu`, `virt.nested` | `virt.nested` | |
| `virt.kvm`, `virt.hyperv`, `virt.apple` | `virt.kvm` | `virt.kvm`: /dev/kvm opens for the worker's jobs |
| `virt.vm`, `virt.wsl` | `virt.wsl` | the worker runs in a VM, or in WSL |
| `disk.kind`, `disk.<kind>`, `disk.ssd` | `disk.nvme` | the work folder's disk |
| `disk.seqreadmbps`, `disk.seqwritembps`, `disk.rand4kiops` | `disk.seqreadmbps>=1000` | MB/s, and 4 KB reads/s |

The CPU features are these:

- x86: sse4_2 avx avx2 fma f16c bmi2 aes sha avx512f avx512dq avx512cd avx512bw avx512vl avx512vnni avx512bf16
  avx512fp16 avx512vbmi avxvnni amx amxbf16 amxint8;
- ARM: neon sve sve2 sme sme2 dotprod i8mm bf16 fp16 aes sha2 sha3 sha512 crc32 lse.

The disk speed takes a few seconds. The worker writes and reads 256 MB sequentially in 1 MB blocks, past the OS's
file cache: F_NOCACHE on macOS, posix_fadvise on Linux and unbuffered I/O on Windows. The result is the median 32 MB
segment of an overwrite pass. Then it does random 4 KB reads, one at a time. The test runs only while the worker has
no job: a minute after it first starts idle, then weekly after 10 idle minutes, and when someone runs
`maison worker rebench`. A worker whose placement is `on-request` or `paused`, such as someone's laptop, is never
timed and reports labels only. So is a worker with `"measureDisks": false` in `worker.json`.

On Windows, the worker reads the CPU's feature bits with PowerShell 7 (`pwsh`, installed for all users) when it
has it. Otherwise it reads only SSE4.2, AVX, AVX2 and AVX-512F through the OS (`IsProcessorFeaturePresent`).
Nothing is compiled on the machine.

The hardware shows up in these places:

- `maison worker list --hardware` prints each worker's CPU, virtualization, disks, memory and GPUs.
- The dashboard shows it on each machine's page, under "Hardware".
- The desktop indicators end each machine's line with a short form, such as
  `Intel Core i9-10900K · RTX 3090 24 GB · NVMe 1586 MB/s · Hyper-V`.
- The MCP `workers` tool includes it with `detail`.

On the machine itself, `maison worker hardware` prints what the worker reports, to compare with `lscpu`, `sysctl`
or Coreinfo. `--measure` times each disk too, and `--json` prints JSON.

## Default commands

Each type and action has a default command. `--arg` adds arguments to the last step. `--command` replaces the
default, but node jobs still get the dependency install step first.

| Type | Actions |
|---|---|
| dotnet | `restore`, `build`, `test`, `publish`, `pack`. Tests write TRX with `--logger trx`, or `--report-trx` when global.json opts in to Microsoft.Testing.Platform |
| node | `install`, `build` (`<pm> run build`), `test` (`<pm> test`), `lint`. The package manager comes from the lockfile, and a lockfile means `npm ci` |
| go, rust | `build`, `test` |
| python | `test` (`python3 -m pytest -rf`) |
| java | `build`, `test`, with the repository's Gradle or Maven wrapper if it has one |
| cmake, swift, godot | `build`, `test` |
| shell | `run`, with `--command` |

The definitions are in `plugins/adapters/`, and [writing a build adapter](adapters.md) shows how to add a type.

## How a test suite is split

`maison run --shards N`, or `shards` in the MCP `run` tool, lists the tests on one machine. It cuts them into pieces of
about equal run time, learned from earlier splits of the same repository: up to 3 pieces for each of the N ways. It runs
up to N at once, one per machine first, and a machine that finishes takes the next. A suite that leaves cores idle, such
as long serial tests, can take an N above the number of machines.

| type | split by | how a piece runs its share |
|---|---|---|
| dotnet (VSTest, or xunit.v3 on Microsoft.Testing.Platform) | test class | `dotnet test --filter FullyQualifiedName~Class.\|...` / `--filter-class Class` |
| node (`node --test FILES`) | test file | the test script's earlier `&&` steps, then `node --test` with its files |
| python (pytest) | test file | `pytest FILES` |
| go | package | `go test PACKAGES` |
| java (Gradle, Maven) | compiled test class | the whole run without the other pieces' classes |
| swift | test class, or a test function outside one | `swift test --filter '^Class[/(]\|...'` |
| rust (cargo-nextest) | nextest's own partition | `cargo nextest run --partition count:K/N`; piece 1 also runs the documentation tests |
| cmake (CTest) | CTest's own stride | `ctest -I K,,N` |

A project it can't take apart fails at once and says why; run it whole. Examples are a node test script that isn't
`node --test FILES`, one with a `posttest` script, and a Maven project that chooses its own test classes. So does a
suite that lists a test without its class, such as .NET tests with display names: a piece couldn't name it, so it would
never run.

## Placeholders in a sweep

A sweep is one command over many values, with `--over`. Each piece gets these in its command and arguments:

| Placeholder | Becomes |
|---|---|
| `{n}` (the name given in `over`) | one value: the piece runs the command once per value |
| `{values}` | all the piece's values in one command, space-separated, each quoted; an argument that is exactly `{values}` becomes one argument per value |
| `{from}` `{to}` | the first and last value of a range piece |
| `{shard}` `{shards}` | the piece's number (from 1) and how many there are |

It also gets the variables `MAISON_SHARD_INDEX`, `MAISON_SHARD_COUNT`, `MAISON_SHARD_START`/`END` or
`MAISON_SHARD_ITEMS`. `shards: N` asks for N pieces and `shardSize: K` for K values each. By default the values are cut
into many small pieces handed out as machines free up, so faster machines take more. With `out`, the sweep's output is
written when it has finished. Each piece's output (stdout and `[err]` lines) goes to `OUT/logs/piece-N.log`. The files
the pieces kept (`artifacts` globs) all go into `OUT`, in piece order; a name two pieces both wrote is kept once and
reported.

Leading zeros are kept: `id=001..010` gives 001, 002, up to 010. A piece that uses a placeholder runs only on workers
whose version fills it in.

In MCP, the same sweep is one `run` call:

```json
{
  "over": "n=1..200",
  "command": "python sim.py --seed {n}",
  "artifacts": ["out/**"],
  "out": "results"
}
```

## How results from every OS are compared

Before comparing, Maison normalizes failures: paths relative to the checkout, forward slashes, and no carriage
returns or timings. So the same failure on several OSes is listed once, under all of them. The group id, `g-...`,
works with `maison job` and the MCP `job` tool like a job id. In the API, `allOs` asks for such a run.

## What is known about a failed test

The pool keeps the result of each test for 90 days. A failure is compared with earlier runs of the same job on the same
system: the same project, command, arguments, folder, environment and `--version`. Only runs of commits that come before
yours count, so another branch doesn't matter.

| The line | What it means |
| --- | --- |
| `new: it passed on windows at a1b2c3d, 23 commits back` | The newest earlier result is a pass, at that commit |
| `new: it passed on windows at your last commit, a1b2c3d` | Your uncommitted changes broke it |
| `failed before: on windows at a1b2c3d, 5 commits back` | It failed there already |
| `unsteady: on windows it both passed and failed on this same code` | It fails only now and then |
| `differs by machine: passes on studio-pc, fails on office-pc, on this same code` | The machines differ, not the code |

- .NET, Java, Swift and Python tests are known one by one. For Node, Go and Rust, only runs where every test passed
  count as a pass, and the line then starts with "the whole run passed".
- The line is missing when nothing is known, and for tests on a machine with a Maison older than 0.3.1.

## How a commit is found

`maison bisect` tests the commits of the main line, the one that `git log --first-parent` shows, between a good commit
and the failing code. This is what counts as broken:

| Given | Broken when | Can't be tested when |
| --- | --- | --- |
| a test | that test failed | it isn't among the tests that ran, or the code didn't build |
| a test run with no failed test | the run failed, such as for low coverage | the code didn't build |
| `--command` | the command ended with anything but 0 | it ended with 125 |
| a failed build | the build failed | |

- A run that a machine couldn't finish is tried once more elsewhere. It never counts as broken. A run that reached its
  time limit doesn't either, unless the job you started from did too.
- Each commit is a job like any other. It waits its turn, gets the SDK that its own `global.json` asks for, and runs in
  the sandbox if the project does.
- A runner that names only its failures, such as Jest, never says that a test is missing. A commit from before the
  test was written counts as passed then.
- For .NET, Java, Swift, Python, Go and `node --test`, only the test's own class, file or package runs, when Maison can
  tell which it is. If the test behaves otherwise without the others, the whole suite runs. If the
  job's arguments already choose the tests, they are used as they are.
- With one machine for a system, two commits run at once if it takes several jobs. With more, there is one on each.
- At most 5,000 commits can lie between the two ends.
- Files in Git LFS are only placeholders in earlier commits, and submodule folders are empty. The first line says so.
- A test that was renamed is another test: the search can't look past the new name.

## How the same files are compared

With `--all-os --same GLOB`, each worker hashes the files that match after the last step, and the coordinator compares
the hashes. The patterns are those of `--artifacts`. Give the option more than once, or put commas between the patterns.

| What happened | The run ends as |
| --- | --- |
| The same names and bytes on every system | passed |
| A file differs, or is missing on a system | failed, with the files and systems |
| The job failed on a system | failed, and nothing is compared |
| No file matches on any system | error |
| Files match, but the run wrote none of them | error, because they are the files you sent |
| A system of your pool had no machine that could run it | error, with the systems that were the same |
| Only one system could run it | error |
| More than 1,000 files match on a system | error |
| A machine has a Maison older than 0.3.1 | error, with the machine to update |

- Links aren't compared, only files.
- A file counts if the run wrote it on at least one system, also when it wrote the same bytes again. Other files that
  match are left out, and the result says how many. They can be left over from an earlier run, or be part of the
  project.
- A command that skips files that are up to date doesn't write them. Use `--clean` with it, or let it delete them first.
- Different line endings count as a difference, and the result says when they are the only one. They usually come from a
  program that writes the system's own line ending.

## Kept files

Globs match from the top of the repository. `**` is any number of folders, and `*` and `?` stay within one name. The
test results the worker collects are under `results/`. Matching ignores case on Windows, and `.git` is skipped.

After the job, the worker packs the matches with tar and zstd, or gzip where Node has no zstd, and uploads them.
The verdict doesn't wait for the upload. It says `artifacts: uploading`, and `maison job` later says
`artifacts: N files, X MB, kept until ...`. `maison artifacts` waits for the upload, 25 seconds by default
(`--wait SEC`). Files keep their relative paths, and nothing is written into `.git`, `.github`, `.vscode` or
similar folders.

The coordinator's `coordinator.json` sets these limits:

- `artifactMaxMB`, 500 by default, is the most a job keeps, uncompressed. A plugin job, such as a render or an
  encode, brings back up to `pluginOutputMaxMB`, 20480 by default. Over the limit, nothing is uploaded and the job
  says so, naming the largest files. The verdict is unaffected.
- `artifactMinFreeMB`, 2048 by default: the coordinator refuses an upload that would leave less than this free on
  its data volume. Stored artifacts count in the status's disk figures, as `health.artifactsBytes`.
- `artifactRetentionDays`, 7 by default: the hourly maintenance pass deletes artifacts this long after the job.

The coordinator stores them in `<data>/artifacts/<job>/`. The dashboard's job page lists the files with links and a
"Download all" button. The MCP `list_artifacts` tool gives the same list. The API has these routes:

- `GET /api/jobs/:id/artifacts`: status, files and URLs;
- `GET /api/jobs/:id/artifacts/archive`: the whole archive;
- `GET /api/jobs/:id/artifacts/file?path=P`: one file;
- `DELETE /api/jobs/:id/artifacts`: delete them.

With `--keep-on-failure`, or `keepOnFailure` in MCP, the job runs in a fresh checkout. If it fails, the worker keeps
that checkout for a day, or until more than 20 are kept. The worker-wide `keepFailedJobDirs` setting still exists; with
warm workspaces it keeps only the job's results folder.

## What is sent

`maison push`, and `maison run`, refuse a path that isn't in a git repository. They also refuse a snapshot whose
uncommitted and untracked files, or whose upload, are over 200 MB, and they name the biggest files. Add build
output to `.gitignore`, or set `MAISON_PUSH_MAX_MB` to change the limit.

Git submodules aren't sent. A checkout with one in it is refused, naming its folder, because the job would find that
folder empty. `git submodule deinit PATH` takes one out that the job doesn't need. The same goes for another git project
inside this one. Add it to `.gitignore` if the job doesn't need it.

Git LFS files that you have here are sent with their content. If that would put the upload over the limit, the job gets
only their placeholders, and the result names them.

## Requirements in the API

A job submitted through the API or the MCP `submit_job` tool says where it may run in `requirements`, with these
fields:

- `os`: `macos`, `linux` or `windows`;
- `arch`: such as `arm64` or `x64`;
- `version`: a toolchain version prefix, such as `"8.0"` for the .NET SDK 8.0.x. See [.NET SDKs](#net-sdks);
- `labels`: labels the worker must all have;
- `workerId`: one worker only;
- `minMemoryMB` and `minDiskMB`: memory, and free space in the work folder beyond the worker's own margin;
- `needs`: facts, as in [facts and needs](#facts-and-needs);
- `secrets`: names of secrets the job gets as environment variables;
- `sandbox`: run in the sandbox, on macOS and Linux workers. See [job isolation](sandbox.md).

## .NET SDKs

When a worker starts, it looks for .NET on PATH and in the usual folders: `~/.dotnet`, and the ones that Homebrew, Linux
packages and Microsoft's installers use. It notices a new SDK in those installs within a few minutes. After adding a new
install, run `maison worker rescan ID`. To add an install somewhere else, name it in `worker.json`:

```json
"tools": { "dotnet": [{ "path": "/opt/dotnet-10/dotnet" }] }
```

The nearest `global.json` counts, from the job's folder up to the top of the project. Its `version`, `rollForward` and
`allowPrerelease` mean what they mean to .NET.

- A `dotnet` job without a command of its own, such as `dotnet/test`, runs only where an SDK fits.
- A job whose command runs `dotnet` waits for a machine where one fits, also when others are free. If those machines
  are all offline, paused or on request only, it goes to another one.
- With `--version`, a `dotnet` job needs an SDK of that version. If there is a `global.json` too, one SDK must meet
  both.
- A project without a `global.json` uses the .NET on PATH, as before.

On the machine, the install that fits goes first on PATH, and `DOTNET_ROOT` points to it. If the .NET on PATH fits,
nothing changes. A job that sets `PATH` or `DOTNET_ROOT` itself keeps its own.

Maison leaves the choice to .NET if the `global.json` has no SDK version, has `paths`, or can't be read. It does the
same for a job from a git address when it picks the machine, because it hasn't seen the project's files yet.

## A job for one worker

A job pinned to one worker with `requirements.workerId` waits while that worker is offline, and `maison job` says
so. If the worker stays offline for `pinnedOfflineGraceSec` seconds, the job fails with "worker <id> offline". The
setting is in `coordinator.json`, and the default is 600.

## When memory runs out

The worker looks at the machine's memory once a second. What it does depends on how much programs can still get:

| Left | What happens |
|---|---|
| Under 10%, or under 2 GB | The machine takes no new job while others run there. |
| Under 5%, or under 1 GB | The machine takes no new job. The second time in a row, the job that uses the most is stopped. |

On a machine with less than 8 GB, the fixed amounts are a quarter and an eighth of its memory. In a container or a
service with a memory limit, that limit counts as the machine's memory.

A job that uses under 1 GB is never stopped for memory, and neither are programs that aren't Maison's. If other programs
filled the memory, the worker's log says so. Build servers that several jobs share, such as MSBuild's nodes, don't count
as a job's memory. On Windows, a test program started by a build server from an earlier job doesn't count either, so
Maison can't see how much such a job uses. Programs in a job's containers and graphics memory aren't counted.

A stopped job is an error, not a failed test, so the test history and `maison bisect` leave it out. It starts again on a
machine with at least a tenth more memory, once. A job sent to one machine by name stays there.

A job can also fill the memory faster than the worker can look. On Linux, the system then ends that job's programs
first. The worker goes on and reports the same error. macOS and Windows have no such order, so the machine can be slow
for a moment until the worker stops the job.

## How a worker keeps its disk free

A worker cleans its work folder at start, every 30 minutes when idle, and at once when free disk falls below twice
`minDiskFreeMB`. It does these things:

- It deletes job folders that no running job owns. With `keepFailedJobDirs`, failed ones are kept a day, 20 at most.
- It deletes workspaces unused for 7 days, and when disk is low, the least recently used ones. It never deletes one
  in use.
- It deletes warm clones unused for 30 days. In the others it prunes worktrees, drops snapshot refs older than 30
  days beyond the newest 50, and runs `git gc --auto`.
- It trims package caches above `cacheMaxMB`, 20480 by default, by dropping the entries changed longest ago.
- It deletes the input files of plugin jobs (scenes, videos) that no job used for a while. When disk is low, it deletes
  the ones unused longest until there is room. A job that needs them again fetches them again.

The heartbeat carries the sizes of the caches, clones, workspaces and job folders. The MCP tool call
`workers({detail: true})` shows them.

## How the CLI finds the coordinator

`maison login` and `maison config --url URL` save the coordinator's address and a key. `MAISON_URL` overrides the
address, and `MAISON_TOKEN_FILE` names a file with the key. In a script, set `MAISON_FINGERPRINT` too, to the
fingerprint that the Access page shows. The key then goes only to your pool, and not to whatever answers at that
address. `MAISON_TOKEN`, the key itself, still works with a warning, and stops working in the next release. On the
coordinator's own machine, the CLI falls back to the coordinator's config.

With no address saved, the CLI stops and says so: it never sends a key or a job to a coordinator that merely answers
on the network. `maison login` searches the network, and you approve the login on the pool's dashboard.
`maison discover` runs the same search and only prints what it finds; see [networks](networks.md).
