# Running jobs

This page is for anyone who builds and tests code on a Maison pool. After reading it, you can run your tests on the
pool, choose where they run, split a slow suite over several machines and get files back.

## Before you start

You need [Maison on your computer](install.md) and a project in a git repository. The machines need the tools your
project uses, such as Node or the .NET SDK.

## Run your tests

In the project's folder:

```console
$ maison run
passed: photo-site node/test on linux-box in 0.2 s (3 tests passed)
```

Maison sends your code to the pool, runs the tests on the best free machine and prints the result. The first line is the
answer. If tests failed, their names, files and lines come next.

The code is what's in your folder now, with the changes you haven't committed and any new files. Your branch and your
git index stay as they are.

Maison works out from the files what kind of project it is. To do something other than test:

```bash
maison run --action build                        # build it
maison run --command "npm run lint"              # your command, with the packages installed
maison run --type shell --command "make check"   # your command, and nothing before it
```

[Default commands](job-reference.md#default-commands) lists what Maison runs for each kind of project.

## Follow a job

Every job has an id that starts with `j-`. Work that is split has one for the whole, which starts with
`g-`, and one for each piece. The job's page on the [dashboard](dashboard.md) shows the same as these commands:

```bash
maison job j-3f2a9c41d0             # how it went, or how far it is
maison logs j-3f2a9c41d0            # the start and end of its output
maison logs j-3f2a9c41d0 --follow   # new lines as they come
maison cancel j-3f2a9c41d0          # stop it
```

They take a `g-` id too, apart from `maison logs`, which shows one piece.

In a terminal, `maison run` waits until the job ends. Ctrl-C stops the waiting, and the job goes on. In a script it
waits at most 50 seconds, then prints the command that goes on waiting. Its exit code is 0 for passed, 1 for failed, 2
when the job couldn't run and 3 while it still runs.

## Choose where it runs

Maison picks the machine that should finish first. You can narrow the choice:

```bash
maison run --os windows              # on Windows
maison run --worker office-pc        # on this machine only
maison run --version 8.0             # where this version of the tool is, such as .NET SDK 8.0
maison run --needs docker            # where Docker works
maison run --needs "gpu.vram>=16000" # where a graphics card has 16 GB or more
maison run --needs "memoryMB>=32000" # where the machine has 32 GB of memory or more
```

`maison worker list` shows your machines, and `maison worker list --hardware` what is in them.
[Facts and needs](job-reference.md#facts-and-needs) has everything you can ask for.

## A .NET project with a `global.json`

If your project's `global.json` asks for an SDK, Maison follows it. It sends the job to a machine with an SDK that the
file accepts, and runs the job with that SDK, even if another one comes first on that machine. You don't have to change
PATH. The job's log names the SDK's folder when it isn't the usual one.

If no machine has such an SDK, Maison tells you what the file asks for and what each machine has.
[.NET SDKs](job-reference.md#net-sdks) has the details.

## Run on every system at once

`maison run --all-os` runs the job on Linux, macOS and Windows, wherever you have a machine for it. You get one result.
A test that fails on two systems is listed once, with both names. [Test your code on Windows, macOS and
Linux](how-to/test-on-three-systems.md) shows it from start to finish.

## Check that every system writes the same files

If your program must give the same result everywhere, such as reference files, a save game or a generated map, name the
files with `--same`:

```bash
maison run --all-os --command "node scripts/make-maps.js" --same 'maps/*.json'
```

The run passes only if every system wrote the same files, byte for byte. Otherwise it says which ones differ, and where:

```
files that differ (maps/*.json), 2 of 40:
  - maps/desert.json: linux and macos agree; windows differs
  - maps/forest.json: windows differs only in its line endings
```

The files are kept, so `maison artifacts` gets each system's copy. The reference lists
[what the run says in each case](job-reference.md#how-the-same-files-are-compared).

## Split a slow test suite

```bash
maison run --shards 4
```

Maison lists the tests, cuts them into pieces and gives the pieces to your machines, up to 4 at a time. You get one
result, with all counts added up and the failed tests by name. It remembers how long each test took, so the next split
is more even.

This pays off when a suite takes a few minutes or more. A short one is faster in one piece. It works for .NET, Node,
Python, Go, Java, Swift, Rust and CMake projects, and
[the reference](job-reference.md#how-a-test-suite-is-split) says how each one is cut.

If Maison can't split a project, it says why at once and runs nothing. A Node project, for example, needs a test script
that is `node --test` with files.

## Run one command over many values

For a simulation with 200 seeds, or a list of sizes to try, give the command once and the values beside it:

```bash
maison run --over n=1..200 --command "python sim.py --seed {n}" --out results
```

Maison runs the command once for each value and replaces `{n}` with it. Machines that are faster get more of the values.
These are the forms a list of values can take:

- `n=1..200`, a range; `id=001..010` keeps the zeros;
- `seed=3,17,40-42`, numbers and ranges;
- `size=small,medium,large`, words.

A value that fails doesn't stop the others. The result names the ones that failed, each with its last line of output.
`--fail-fast` stops at the first one instead.

With `--out`, what each piece printed is in `results/logs`. To get the files that the command writes, add
`--artifacts 'out/**'`, and they land in `results` too. A command that should get several values at once can use
[other placeholders](job-reference.md#placeholders-in-a-sweep).

## Get files back

Name the files to keep, and get them when the job is done:

```bash
maison run --action publish --artifacts '**/publish/**'
maison artifacts j-3f2a9c41d0 -o out   # into the folder out
```

The pattern starts at the top of the repository. `**` stands for any number of folders. A pattern without a `/`, such as
`*.trx`, finds the file in any folder. You get the files of a failed job too.

After `--all-os`, there is a folder for each system: `out/linux`, `out/macos` and `out/windows`. The pool keeps the
files for 7 days, and `maison artifacts forget` deletes them sooner. The job's page on the dashboard has them too.

## Look closer at a failed job

`maison logs` has the whole output, a part at a time. To look at the folder the job ran in, run it again with
`--keep-on-failure`. If it fails, the machine keeps that folder for a day, and `maison job` says where it is.

## Find the commit that broke a test

A failed test comes with what the pool knows about it: whether it's new, failed before, or fails only now and then. When
it passed at an earlier commit, `maison bisect` with the job's id finds the commit that broke it. [Find the commit that
broke a test](how-to/find-the-commit.md) shows how.

## If a job needs too much memory

Maison watches the memory of every machine. When one has almost none left, Maison stops the job there that uses the
most, and the machine and its other jobs go on. The job then starts again on a machine with more memory, once. If there
is no such machine, or you sent the job to that one by name, the result says what happened:

```
error: stopped on laptop: the machine was almost out of memory
  the job was using 26.4 GB, and 1.5 GB of 30.7 GB was left
  machines with more memory: office-pc (64 GB)
```

`maison job` shows the most memory that a finished job held. Maison measures every few seconds, so the figure can be
missing or too low for a job that ran under 5 seconds, or under 20 on Windows. If a job always needs a large machine,
say so with `--needs`, as in the example above. The reference has
[the exact limits](job-reference.md#when-memory-runs-out).

## If something goes wrong

These are the usual cases:

- "No worker meets" what you asked for: a worker is a machine that runs jobs, and none has it. The message names the
  closest ones and what they lack. After you install it on one, choose "Check for new tools" on that machine's page.
- The job waits: every machine that can run it is busy or off. `maison job` says which. After 24 hours without a machine
  that could run it, the job fails.
- "Refusing to push": the changes you haven't committed are over 200 MB. The message names the biggest files.
  Add build output to `.gitignore`, or raise the limit with `MAISON_PUSH_MAX_MB`.
- The folder of a git submodule stops the run: submodules aren't sent. If the job doesn't need it, take it out with
  `git submodule deinit PATH`. Another git project inside yours works the same way: add it to `.gitignore`.
- It passes on your computer and fails on the pool: the job sees only the files in the repository, on a clean machine.
  Look for a file that git ignores, or a tool that only your computer has.

## More

These pages go on from here:

- [Job reference](job-reference.md): facts, default commands, limits and the API.
- [Schedules](schedules.md): jobs that run every night or on each new commit.
- [Plugins](plugins.md): renders, encodes and jobs of your own.
- [Command reference](cli.md): every option of every command.
