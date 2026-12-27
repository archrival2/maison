# Writing a build adapter

This page is for anyone who wants `maison run` to build and test projects of a toolchain Maison doesn't know yet.
After reading it you can write an adapter, put it on your workers and check that it works.

An adapter teaches Maison a build toolchain. It says how to see that the toolchain is installed on a worker, how to
recognise one of its projects, and which commands build and test it. It is one file, `adapter.jsonc`, in a folder of
its own. Adding one needs no code change. The format is Maison's shared file format ([file-format.md](file-format.md)):
JSON with comments, with a `schemaVersion`.

The built-in adapters are in `plugins/adapters/`: dotnet, node, go, rust, python, java (Gradle and Maven), cmake (C
and C++) and swift. Read them alongside this guide.

## Where to put it

An adapter goes in two places:

- On each worker that should offer it: `<data>/config/plugins/<name>/adapter.jsonc`, or a folder listed in
  `definitions` in `worker.json`. The worker reads adapters at start. Restart it after adding one, and the toolchain
  shows up in its capabilities when `detect` finds it.
- On the machine you run `maison` from: the same place. `maison run` with no `--type` reads the adapters'
  `infer` markers there.

A repository can't bring an adapter: its commands would run on every worker.

## A worked example: Zig

```jsonc
// Zig: zig build, zig build test.
{
  "$schema": "../../../schemas/definition.schema.json",
  "schemaVersion": 1,
  "kind": "adapter",
  "name": "zig",                                   // the job type: maison run . --type zig
  "description": "Zig with zig build",
  "detect": {
    "versions": { "run": "zig version" },          // no version in its output: not installed
    "tools": { "zls": { "run": "zls --version" } } // reported too; an action may need it
  },
  "infer": { "priority": 35, "markers": [{ "file": "^build\\.zig$" }] },
  "actions": {
    "build": { "steps": [{ "name": "build", "run": ["zig build"] }] },
    "test":  { "steps": [{ "name": "test",  "run": ["zig build test --summary all"] }] }
  },
  "env": { "ZIG_GLOBAL_CACHE_DIR": "{cache}/zig" },
  "caches": ["zig"]
}
```

With this on a worker that has `zig`, `maison run .` in a folder with `build.zig` tests it on that worker only, and
`maison worker list` lists `zig 0.13` among its toolchains. The job's own arguments go after the last step's command:
`maison run . -- -Doptimize=ReleaseFast`.

## The fields

**`name`**: the job type, in lower case. `shell` is built in and can't be used.

**`detect.versions`**: `run` is a shell command, with `windows` instead of it on Windows. `match` is a regular
expression. Its group `version` (or its first group, or the whole match) is a version. With `"all": true`, every
match counts: `dotnet --list-sdks` lists one SDK per line. Without `match`, the first thing that looks like a
version counts. A failing command or no match means the toolchain isn't there, and the worker doesn't offer the type.

**`detect.installs`** is for the dotnet adapter only: where to look for .NET besides PATH. `windows`, `macos` and
`linux` list the programs to try, and `run` is the command that lists one install's versions, with `{exe:q}` for the
program. `detect.versions.match` reads the answer too, and its group `root` is the install's folder.

**`detect.tool`**, instead of `versions`: the toolchain is a tool definition's installs, found through
`worker.json` `tools`, PATH and the usual folders. Use it for a toolchain that is usually portable or has long
versioned names, such as Godot's `Godot_v4.8-stable_win64_console.exe`. `{ "name": "godot", "needs": "headless" }`
counts an install once its `headless` probe passed, and the type's versions are those installs' versions. The steps
get `{tool.godot.path}`, the preferred install that counts. They also get `{tool.godot.<capability>.path}`, an
install that proved that capability, such as `tool.godot.dotnet.path`.

**`detect.tools`**: related programs, detected the same way. Their versions are shown with the worker, and each one
found is a variable, `tool.<name>`, for `if` pieces and helpers: rust runs `cargo nextest` when `tool.nextest` is
set. An action with `"needs": "<tool>"` (or a list, any of them) is offered only where it was found: cmake's `build`
needs one of clang, gcc or msvc.

**`infer`**: how `maison run` with no `--type` recognises a project. It has these parts:

- Each marker is a regular expression for a file name, looked for up to `depth` folders down. Hidden folders and
  `node_modules`, `bin`, `obj`, `dist`, `target` and `TestResults` are skipped.
- `has` is a JSON field the file must have (node: `scripts.test`). With `"unclear": true`, a file without that field
  stops the search, because nothing obvious can be run.
- Adapters are tried in `priority` order, lowest first: dotnet 10, node 20, rust 30, go 40.
- `action` is what runs, `test` by default.

**`actions`**: each action has a list of `steps`. Every type can also run a custom command (`--command`): that is
the `run` action, offered by every type, so an adapter can't define it. A step has these parts:

- A step has a `name` and a `run` command. The command is a list of pieces, joined with spaces, as in plugins:
  - `{var}` is replaced by a variable's value;
  - `{var:q}` is the value quoted for the shell;
  - `{"if": "var", "then": [...], "else": [...]}` adds pieces when a variable is set.
- `cwd` runs the step somewhere other than the job's folder, e.g. `{installDir}`.
- `path` is a list of folders searched for programs before PATH, e.g. `["{installDir}/node_modules/.bin"]`.
- `if` / `unless` skip a step on a variable.
- `okExit` lists exit codes besides 0 that mean the step went well, such as `[101]` for a program's warnings.
- `okExitWithTests` does the same for a test step, but only if at least one test passed and none failed.
- `skipWhenUnchanged` writes a marker file after the step succeeds. The step is skipped while the marker holds the
  same value. Node uses it to skip `npm ci` in a warm workspace when the lockfile hasn't changed.

`{"if": "seatbelt"}` is true when the job runs in macOS's sandbox. An action's `sandbox: { needs, why }` says what a
sandboxed run of it needs besides a sandbox, such as `["sandbox=bwrap"]`, and why. The refusal quotes it when no
machine has it; the dotnet adapter's `test` is an example. [sandbox.md](sandbox.md) covers job isolation.

**`prepare`**: steps run before every action whose `prepare` isn't false, and before a custom command. Node installs
dependencies here.

**`env`**: variables for every build job of any type. A `shell` job that calls `dotnet` gets the NuGet caches too.
Two things apply to its values:

- `{cache}` is the worker's cache folder, kept between jobs and trimmed by the disk caps.
- A value can be `{"value": "...", "unless": "nodeReuse", "notFor": ["publish"]}`, also with `if`.

**`results`**: test report formats read from the job's results folder: `trx`, `junit`. Point the test command at
`{resultsDir:q}`. The console output is read as well, so failures from runners that write no report are still
found.

**`reportDirs`**: folders, relative to the job's folder, where the tools write their own reports, read as well
(java: `target/surefire-reports`, `*/build/test-results`; a `*` segment matches any one folder). Only files
written during the job count, since a warm workspace keeps the reports of earlier jobs.

**`caches`**: the folders the adapter fills under `{cache}`, for the disk report.

**`project`**: a built-in helper for logic a file can't say well. It only adds variables. These are the helpers:

- `dotnet`: `mtp` (Microsoft.Testing.Platform, from global.json) and `trxReport`.
- `node`: `pm`, `install`, `installDir`, `installKey`, `installScripts`, `hasDeps`, `runScript` and `testScript`. The
  package manager comes from the nearest lockfile up to the repository root.
- `python`: `projectDir`, `envKey`, `python` and `pytest` (the commands), and one of `uv` (uv.lock and uv here),
  `poetry` (poetry.lock and poetry here), `venv` (requirements files or a pyproject, and working virtual environments:
  `.venv` in the project, rebuilt only when its inputs change) or `plain`. The virtual environment also gets the project
  itself, and its `test` and `dev` extras and `[dependency-groups]`, when they can be installed.
- `java`: `projectDir`, and `gradle` with `gradleCmd` or `maven` with `mavenCmd`; the repository's wrapper
  (`gradlew`, `mvnw`), also one further up in the repository, is preferred over the worker's own gradle or mvn.

## Variables every adapter has

| Variable | Value |
|---|---|
| `action` | the job's action (`test`, `build` ...) |
| `ownNode` | the Node.js that the worker runs on, for a helper script beside the adapter (`{ownNode:q} {adapterDir:q}/x.mjs`): a project of another language may be on a machine without Node.js |
| `resultsDir` | where test reports go (`{resultsDir:q}` in a command) |
| `nodeReuse` | set in a warm workspace, which persists between jobs |
| `windows` | set on Windows |
| `tool.<name>` | a `detect.tools` entry this worker has (its version) |
| `tool.<tool>.path`, `tool.<tool>.<cap>.path` | with `detect.tool`: the program of the install that runs the job |
| `cache` | (in `env` only) the worker's cache folder |
| `split` | (in `env` only) set in the jobs of a test suite split with `--shards` |

## Checking a new adapter

These show whether an adapter works:

- `maison worker detect`, run on the worker, prints what it would report, its toolchains included. Add `--fresh` to
  check every toolchain again instead of using what was found in the last day. `maison worker list` shows the
  toolchains once the worker has restarted.
- A job of a type no worker has is refused naming the toolchain ("no worker has the zig toolchain (the pool has
  ...)"); an action no worker can do names what it needs.
- A broken file is refused with the reason in the worker's log ("definitions: ..."), and the worker carries on
  without it.
- `schemas/definition.schema.json` lets an editor check the file as you type.
