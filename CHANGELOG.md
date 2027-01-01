# Changelog

This page is for anyone updating Maison. It lists what changed in each version, newest first. Versions follow
semantic versioning, with 0.x versions until 1.0.

## 0.4.0 (2027-01-01)

New in this version:

- Maison looks for a new version on GitHub every hour, and the dashboard tells you when there is one. "Update all
  machines" then downloads and installs it. Nothing about your pool is sent, and you can turn the check off.
- "Check for updates" in Settings, Updates looks for a new version at once.
- When an update has failed and a later version is out, the page offers to update to that one instead.

Fixed:

- Settings, Updates didn't say what to do when a pool can't be updated from the dashboard.
- Opening the dashboard from the icon replaced the owner's sign-in in that browser with the machine's, so the dashboard
  asked to "Sign in as the owner" again. The owner's sign-in now stays.

## 0.3.5 (2026-12-31)

New in this version:

- You choose which jobs notify you, under Notifications in the icon's menu: every job, only failures, or none. Each of
  your computers has its own choice.
- A cancelled job no longer notifies you.

Fixed:

- A computer with a key to the pool could make the coordinator stop responding for a while, through a flaw in the
  WebSocket library. Maison now includes the fixed version of that library (ws 8.23.4).

## 0.3.4 (2026-12-30)

Fixed:

- The icon in the tray or menu bar offered to pause its machine even when it wasn't allowed to, and the machine went on
  taking jobs. The icon now opens the dashboard's page for that machine instead.

## 0.3.3 (2026-12-30)

New in this version:

- A job that fills its machine's memory no longer takes the machine down. Maison stops the job in time, says how much it
  used, and starts it again on a machine with more memory.
- `maison job` and the job's page show the most memory that the job held.

Fixed:

- On Linux, the worker and all its jobs stopped when the system ended one job for memory.
- The memory of a Mac was shown as nearly full, which could keep renders and other plugin jobs away from it.

## 0.3.2 (2026-12-28)

New in this version:

- `maison blender SCRIPT.py -- ARGS` runs a Python script in Blender on the pool, for example to build a scene or
  simulate cloth. The files that it saves in the folder `MAISON_OUT` come back, and an error names the script's file and
  line. AI apps have it as the tool `blender`.
- `maison render SCENE --from ID` renders a scene that an earlier job kept on the pool, without sending it again.
- AI apps get the frames of a render as one picture in the answer, up to 12 of them, each with its number. With
  `compare`, an earlier render's frames are above them. In a terminal, it's `--sheet FILE` and `--compare ID`.
- A plugin can say that its program writes among the files sent (`ownFolder`). Each run then has a copy of its own.

## 0.3.1 (2026-12-27)

New in this version:

- A .NET project gets the SDK that its `global.json` asks for. Maison now finds every .NET install on a machine. It
  sends the job to a machine with an SDK that fits, and runs it with that one even if another comes first on PATH. If no
  machine has one, it says what each machine has.
- `maison run --all-os --same GLOB` passes only if every system wrote the same files. It names the files that differ,
  and says when only the line endings do. AI apps and schedules can use it too.
- A failed test now says whether it is new, and at which commit it last passed. It also says when the test failed
  before, when it both passes and fails on the same code, and when only one machine fails it. The pool remembers the
  results for 90 days.
- `maison bisect` finds the commit that broke a test, a command or a build. It tests several commits at once on your
  machines, and goes on when your computer is off. AI apps have it as the tool `bisect`.
- AI agents can open your desktop app or game on Windows and macOS and look at its window, with the tool `use_app`. In a
  terminal, it's `maison app`. It is off until you allow it in setup on each machine. An app opens only when nobody is
  using the machine, and closes when someone is back.

It also fixes these problems:

- Two .NET jobs on one machine could damage each other's NuGet packages when they restored at the same time. Restores
  then failed with "Could not find file" or a missing `.nuspec`. Jobs now share NuGet's locks.
- The result of an `--all-os` run left out a failure with a very short name, and only said "+1 more".
- On a job's page, the log stays where you scrolled it. Before, it went back to the top each time the page refreshed. At
  the end of a running job's log, it now follows the newest line.
- `--shards` with a filter, such as `--filter-not-trait`, failed for .NET tests on Microsoft.Testing.Platform if a test
  project had no tests left. So did `--shards` together with `--ignore-exit-code`.
- A .NET run on Microsoft.Testing.Platform was shown as failed when all its tests passed and one of the test projects
  had no tests to run, for example after a filter. It now passes, and says so. A run without any test still fails.

## 0.3.0 (2026-12-25)

The first public release. It has these features:

- `maison run` builds and tests a git repository on another machine of your pool, and prints the verdict with the
  failing tests. Uncommitted changes are included, and your branch and files aren't touched.
- One run can cover Windows, macOS and Linux at once, with `--all-os`, and gives one result.
- A slow test suite, or one command over many values, is split across the machines.
- Plugins split bigger work: Blender renders, audio and video encodes, screenshots, LoRA fine-tuning, mutation tests,
  container images, and Godot, .NET and macOS app builds. You can write your own.
- Your own Python, JavaScript or shell script can run over many files on all your machines. `maison plugin new` writes a
  first one that works, and `maison plugin check` finds its mistakes.
- Coding agents use the pool through MCP. Setup connects Claude, Codex, GitHub Copilot, Grok Build, Antigravity, Qwen
  Code, Kimi Code and opencode.
- Claude Code, Codex and GitHub Copilot can work on the pool's machines: ask, review, patch, or compete on a fix. You
  can also start a session on a machine from the dashboard, and answer its questions there.
- The dashboard shows what runs, what failed and why, and what each machine is doing. Its Settings page changes the
  pool's settings, and an icon in the menu bar, the top bar or on the taskbar shows the pool's state.
- Local model servers on your machines, such as Ollama and LM Studio, can summarize failed jobs, and answer through one
  OpenAI-compatible address.
- Jobs can ask for a GPU, a tool or a version of it, and go to the best machine that has it.
- Schedules run jobs every night, on each new commit or from a webhook.
- Installers for Windows, macOS and Linux open setup in the browser. Another machine joins when you approve it on the
  dashboard and the codes match.
- A computer can join only to send jobs, with nothing running on it.
- Opening Maison again shows one page for that machine: when it runs jobs, its AI apps, its projects, its files and its
  health. It can leave the pool or delete Maison's data from there too.
- Every machine and person has a key of its own, with only the rights it needs, over HTTPS.
- Jobs can run in a sandbox on macOS and Linux, and so can the jobs of repositories you haven't trusted. Turn that on
  on the Settings page. Windows has no sandbox.
- The dashboard updates every machine with one button. A machine on which the new version doesn't start goes back by
  itself.
- The pool can back itself up every night, with a passphrase.

## 0.2.0 (test builds only)

This version was never released. What it added is in 0.3.0.

## 0.1.0 (the builds before 0.2.0, as buildmesh)

Maison was called buildmesh before 0.2.0, and was never released under that name.
