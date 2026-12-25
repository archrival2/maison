# Godot

This page is for anyone who builds, tests or exports Godot 4 projects with Maison. After reading it you can set up
Godot on a worker, test a project on the pool, and export it for Windows, Linux, macOS and the Web.

Three definitions make it up, all plain files under `plugins/`:

- `tools/godot` says how a worker finds Godot and what each install proves it can do.
- `adapters/godot` is the `godot` job type: `maison run --type godot` imports, builds and tests a project.
- `godot-export` is the export across machines: `maison godot-export PATH`, or the MCP tool `godot_export`.

## Install Godot on a worker

Godot is portable. Unpack it anywhere and name it in the worker's `worker.json`:

```jsonc
  "tools": {
    "godot": [
      { "path": "C:\\Tools\\godot-4.8\\Godot_v4.8-stable_win64_console.exe", "preferred": true },
      {
        "path": "C:\\Godot\\Godot_v4.8-stable_mono_win64\\Godot_v4.8-stable_mono_win64_console.exe"
      }
    ]
  }
```

On Windows, name the `_console.exe` build, whose output reaches the worker. The worker also finds installs on PATH
(`godot`, `godot4`) and in the usual folders: Program Files, `/Applications/Godot*.app`, `/opt/godot*` and
`~/.local/bin`.

A change to `tools` applies when the worker restarts. The dashboard says so beside the setting, and updating the
worker to the same version restarts it. After that, the worker notices a new or changed install on disk within a
couple of minutes and probes it again.

## Export templates

Export templates must match the engine exactly: 4.8.stable, and the .NET build has its own. Godot's
self-contained mode works for any account the worker runs as:

1. Put an empty file named `_sc_` beside the Godot program.
2. Open the templates file, such as `Godot_v4.8-stable_export_templates.tpz`. It is a zip.
3. Unpack its `templates` folder to `editor_data/export_templates/4.8.stable/` beside the program. For the .NET
   build the folder is `4.8.stable.mono`.

Without self-contained mode, Godot looks in the account's own data folder: `%APPDATA%\Godot\export_templates`,
`~/.local/share/godot/...` or `~/Library/Application Support/Godot/...`. A service account doesn't share that
folder with you.

## What the probes prove

Each capability is a real headless run on a fresh copy of a tiny project, `tools/godot/probe`. Godot writes into
the project it runs, so the worker never runs the definition's own folder.

| Capability | Counts when |
|---|---|
| `headless` | the project runs headless and prints the engine's version. Without it the machine gets no Godot jobs. |
| `dotnet` | the install is the .NET build, with C# compiled in. Its fingerprint also says `mono`. |
| `export-windows`, `export-linux`, `export-macos`, `export-web` | a test export with the install's own templates wrote a file that checks out: a Windows program (MZ) or Linux program (ELF) with its pack, a macOS app in a zip, or a web page with its WebAssembly. A refusal gives Godot's own reason, and a missing template names its path. |

Export probes take a few seconds each, so the worker keeps their results for a week per install. Run
`maison worker rescan WORKER` to probe again.

## Tests

`maison run` in a folder with `project.godot` runs the project's tests. `--type godot --action test` says the same
outright. The worker imports the project first; a warm workspace keeps `.godot/`, so later runs are quick. Then the
project's own test framework runs headless:

- GUT (`addons/gut`) runs `gut_cmdln.gd`, with the project's `.gutconfig.json` if it has one. Without one, it runs
  every test under `test/` or `tests/`.
- GdUnit4 (`addons/gdUnit4`) runs `GdUnitCmdTool.gd` with `-c`, so every test runs. Without `-c`, GdUnit4 stops a
  suite at its first failure.

Both write JUnit reports, which give each failing test's script and line (`test/test_calc.gd:4`) and the
assertion's words. A project with neither framework is told so.

`--action build` imports the project, loads every script and starts the main scene for one frame. A script that doesn't
parse fails the build, and a test run too: the frameworks leave out a test script that doesn't load. Scripts in
`addons` and `script_templates`, and in folders with a `.gdignore` file, aren't checked.

A C# project has a `.csproj` beside `project.godot`. It runs on an install that proved `dotnet`. On a machine with
only the standard build, it fails and says so.

## Exports

These commands export a project:

```
maison godot-export .                                     # all four targets, in godot-export/
maison godot-export . --targets windows,linux -o out
maison godot-export . --edition dotnet --targets windows  # a C# project, on the .NET build
maison godot-export . --godot 4.8                         # pin the engine version
```

Each target runs on a machine whose probe for that target passed. The export uses the project's own preset for the
platform, the first one for it in `export_presets.cfg`.

A project without a preset for a platform gets a default one:

- x86_64 for Windows and Linux;
- a universal, ad-hoc-signed app for macOS;
- the no-threads build for the Web.

Every target is exported with one engine version. It is the newest version that every target's machine has, or the
one `--godot` pins. Each output is checked before it counts: its format, the project's pack beside or inside the
program, and a plausible size. The result has one line for all targets:

```
built with godot 4.8
export: exported for 4 of 4 targets: linux (game.x86_64, 2 files, 72.3 MB), macos (game.zip, ...
```

## A sample project

`node test/fixtures/godot-sample/make-sample.mjs DIR` writes a small project: a class, a main scene, tests, and
export presets for all four targets. It takes these options:

- `--runner gut` or `--runner gdunit4` picks the test framework.
- `--addons FOLDER` copies in a test framework you downloaded: its release's `addons` folder.
- `--broken` makes one test fail.
- `--csharp` makes it a C# project.

## Known limits

These are the limits of Godot support today:

- The .NET build of Godot 4 can't export to the Web. Its `export-web` probe is refused with Godot's reason, and
  the coordinator refuses a C# project's Web target up front.
- The coordinator can't tell that a project is C# before it places the job. When the pool has both builds, pin a
  C# project with `--needs godot:dotnet`.
- A macOS export from Windows or Linux is ad-hoc signed only, with Godot's built-in signer. Signing with a
  Developer ID and notarizing need a Mac and the owner's certificate.
