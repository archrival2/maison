# Maison's file format

This page is the reference for anyone writing a tool, plugin, engine or adapter definition, or editing Maison's
config files by hand. After reading it you can write a definition from scratch, read every field of one, and know
how Maison finds, checks and upgrades each file. For a gentler start with a worked plugin, see
[plugins.md](plugins.md).

Every file Maison reads that a person writes uses one format:

- tool definitions (`tool.jsonc`);
- plugin definitions (`plugin.jsonc`);
- model-engine profiles (`engine.jsonc`), described in [models.md](models.md);
- build adapters (`adapter.jsonc`), described in [adapters.md](adapters.md);
- `coordinator.json`;
- `worker.json`;
- `helper.json`, the per-user helper's settings, described in [helper.md](helper.md).

## How the format works

Files are **JSON with comments (JSONC)**:

- `//` and `/* */` comments are allowed, as are trailing commas.
- Strings are plain JSON strings.
- A UTF-8 byte-order mark, which Windows editors leave, is ignored.
- Files may be called `.json` or `.jsonc`. `coordinator.json` and `worker.json` keep their names and may contain
  comments.
- Parsing lives in `packages/shared/src/format.ts` (`parseJsonc`). Shell and PowerShell scripts read fields with
  `scripts/jsonc.mjs FILE [FIELD]`, which needs no build.

Every file has a **`schemaVersion`**: `"schemaVersion": <integer>`. Each kind of file has its own counter, and all
are 1 today. A file without the field is treated as version 0.

Each kind has a **JSON Schema** in `schemas/`:

- `definition.schema.json`, for tools, plugins, engines and adapters, told apart by `"kind"`;
- `coordinator.schema.json`;
- `worker.schema.json`;
- `helper.schema.json`.

The schemas are generated from the zod schemas in code (`node scripts/gen-schema.mjs`), and a test fails if a
committed schema is out of date. A file can name its schema with `"$schema"` so that editors complete and check it.
Maison checks every file against the same zod schema when it reads it. Errors name the file and the field, for
example:

```text
plugin.jsonc: split.pieceSec: Too small: expected number to be >=1
```

An unknown field is an error in a definition. In a config file it is reported but not fatal, so an older Maison can
still read a newer config written by hand.

**Migrations** upgrade old files. `MIGRATIONS[kind]` in `format.ts` is an ordered list, and each entry upgrades the
file by one version and says what it changes. Today the only step is v0 to v1, which adds `schemaVersion`.

- Definitions are upgraded in memory, because they often live in a read-only checkout or a repository.
- Config files are upgraded in place. First a copy is saved as `<file>.v<old>.bak`, with the same file mode, so
  token files stay private. Then the new version is written with the comments kept.
- A file whose `schemaVersion` is newer than this Maison understands is refused and never rewritten. The
  coordinator and worker exit with code 78 (configuration error) instead of guessing:

<!-- prose-ok-start: an error message, quoted exactly -->
```text
worker.json: schemaVersion 3 is newer than this Maison understands (up to 1 for a worker-config file); update Maison
```
<!-- prose-ok-end -->

Every migration is kept until version 1.0. After that, migrations are dropped only at major versions, with a message
naming the last release that can upgrade the file.

**The database follows the same rules.** `maison.db` is not a hand-written file, but it is migrated the same way. Before
any migration of a database that holds data, Maison writes `maison.db.v<old>.bak` (with `VACUUM INTO`) and keeps the
last three. A database from a newer Maison is refused.

**Patterns are plain regular-expression strings.** These are the rules for them:

- Every `match`, `expect`, `pattern` and `fingerprint` field is a JavaScript regular expression in a JSON string,
  with backslashes doubled.
- Named groups such as `(?<version>...)` pass values on.
- A leading `(?i)` makes the match ignore case, as it does in other tools.
- Every pattern is compiled when the file is loaded, and a bad one is reported with its field.

## Where files live

Definitions are folders. Each folder holds one `tool.jsonc` or `plugin.jsonc` plus the scripts it uses, such as
`render.py`, in subfolders too. The folder's content hash identifies the definition. It is computed like this:

- It is the full SHA-256 over every file under the folder, subfolders and dotfiles included.
- Each file counts as its path from the folder (with `/`), its length and its bytes, in path order, so no two
  layouts hash alike.
- Symbolic links count by their target.
- Text files are hashed with LF line endings, so a Windows checkout gets the same hash.
- These are left out, here and when a folder is sent: `.git`, `.svn`, `__pycache__`, `node_modules`, `.DS_Store`,
  `Thumbs.db`, `*.blend1` and the like, and the asset cache's `.complete` marker.
- Messages show the first 16 hex digits; approvals store and compare all 64.

Folders are read in this order. A later definition with the same name overrides an earlier one.

| Where | What |
|---|---|
| `<maison>/plugins/` | built-in definitions, shipped with Maison |
| `<data>/config/plugins/` | definitions the user added on that machine |
| folders listed in `"definitions"` in `coordinator.json` or `worker.json` | anything else, such as a shared folder |
| `<repo>/.maison/plugins/<name>/` | plugins a repository brings with it: **untrusted until approved** (below) |

`<data>` is the Maison data directory, the first of these:

1. `MAISON_HOME`;
2. a `maison-data` folder next to the Maison checkout;
3. the OS's standard place: `~/Library/Application Support/maison` (macOS), `%LOCALAPPDATA%\maison` (Windows),
   `$XDG_DATA_HOME/maison` or `~/.local/share/maison` (Linux).

Config files live in `<data>/config/`. Each worker's working files sit under its data directory too, in one work
root (`homePaths().work`): the asset cache, piece working directories and probe scratch space.

## Repository plugins

`maison plugin run <name>`, and a plugin's own command, look in the current repository's `.maison/plugins` when no
installed plugin has that name. The CLI sends the plugin's folder like any input files, and the coordinator reads it
from there. It runs only if `coordinator.json` contains a matching entry:

```jsonc
"approvedPlugins": [
  { "repo": "my-game", "plugin": "bake-lightmaps", "hash": "3f9a0c1d2e4b5a69...(64 hex digits)" }
]
```

These rules apply to repository plugins:

- Without a matching entry, the job is refused (HTTP 403) before anything is queued. The message gives the exact
  entry to add.
- Approval is by the full hash only. A changed plugin, meaning any file under its folder, has a new hash and needs
  approving again. The message shows both hashes in short form.
- The coordinator hashes the files it received, and each worker checks the hash of the files it fetched, so the
  approved hash is the hash of what runs.
- A repository can bring plugins only. Tools are found on each machine.
- A repository plugin may not reuse an installed plugin's name.

## Templates and placeholders

Commands are lists of arguments run directly, without a shell, so nothing needs quoting. An argument is either a
string or one of the conditional objects described below.

Inside a string, `{name}` is replaced:

| Placeholder | Value |
|---|---|
| `{param}` | the value of a plugin parameter, after defaults and machine choices (`{device}` becomes `OPTIX`) |
| `{tool}` | the chosen install's program path |
| `{def}` | the definition's folder on the machine running it |
| `{tmp}` | a scratch directory, for probes |
| `{arch}` | in a plugin: the machine's processor, `x64` or `arm64` |
| `{out}` | the piece's output folder; `outputs.globs` pick from here |
| `{from}` `{to}` | a range piece's first and last item |
| `{shard}` `{count}` | this piece's number (from 0) and how many pieces there are |
| `{items}` | a list piece's items |
| `{input}` | a files piece's input files, as paths inside the files sent |
| `{start}` `{duration}` `{end}` | a time piece's segment, in seconds |
| `{item}` `{stem}` | with `split.each`: this run's item, and a file's name without its extension |
| `{target}` | the length step's file: the input (`split.of`), or, when checking, the joined result |
| `{parts}` `{list}` `{list:concat}` | in a join: the pieces' outputs in order; a file listing them; the same in FFmpeg's concat format |

Placeholders take these formats:

- `{items:,}` joins a list with commas.
- `{shard:04}` pads a number to 4 digits.
- An argument that is exactly `"{items}"`, `"{input}"`, `"{parts}"` or an `args` parameter expands to one argument
  per element.
- A value named with its format, such as `list:concat`, is a value of its own, not a format of `{list}`.
- A parameter that has no value is an error, unless it is guarded by `if`.

Conditionals choose arguments:

```jsonc
// when a parameter is set (not false):
{ "if": "engine", "then": ["-E", "{engine}"], "else": [] }
// when it is that value (for a list: when it includes it):
{ "if": "formats", "is": "mp3", "then": [...] }
// by how this piece was split:
{ "split": { "range": [...], "list": [...], "files": [...], "time": [...], "none": [...] } }
// once per entry of a list value, with {item} that entry:
{ "each": "items", "then": ["-m", "{item}"] }
```

`each` is for programs that want an option before every value.

### Parameters

Parameters (`params`) have one of these types:

- `string`, with an optional `pattern`;
- `int` or `number`, with `min` and `max`;
- `bool`;
- `enum`, with `values`;
- `file`: a path inside the files sent; `ext` limits the extensions;
- `args`: a list of arguments passed through as typed. `expose.passthrough` makes it the command's arguments. Local
  files among them are sent and become paths inside the files sent. The last one, when it isn't a file, names the
  output in `{out}`.

Enum options tie into machine capabilities:

- `needs`: a value requires a tool capability. `"OPTIX": "optix"` places the piece only where the optix probe
  passed.
- `choose`: a value stands for "the first of these the machine can do", such as `"GPU": ["OPTIX", "CUDA"]`. It is
  resolved per machine, so one job can render with OptiX on one machine and CUDA on another.
- `gpu`: the values that use the GPU. These count against the worker's `maxGpuJobs` and its GPU memory checks.
- `list: true`: the value is a comma-separated list of values (`flac,mp3,opus`), and `needs` applies to each.

A string or args parameter can name capabilities with `caps`: a pattern whose group `cap` names a capability of the
tool, such as the encoder after `-c:v`. If the tool's probes looked at that capability, it must have passed on the
machine. Otherwise the job goes elsewhere, or is refused naming it. A capability marked `gpu` makes the job a GPU
job.

`oneOf: [["page", "url"]]` in a plugin means a job gives exactly one parameter of each set. None of them may be
required or have a default.

### Progress, failures and time limits

These plugin fields read a run's output:

- `progress.item`: a pattern matched once per finished item. Its first group names the item.
- `progress.fraction`: a pattern with `done` and `total` groups.
- `progress.time`: a pattern with a group `seconds`, `us` (microseconds) or `hms` (`00:01:02.5`). It says how far into
  its segment a time piece is. FFmpeg's `-progress pipe:1` prints `out_time_us=`.
- `failures`: maps output lines to a reason and a kind. The `message` can use `{group}` and `{0}`.
- `note`: a pattern for a line of the program's output, such as `^MAISON_NOTE (?<note>.+)$`. Group `note` of the
  last such line becomes the result's note, and a passed job's note ends its verdict line.

A failure has one of these kinds:

| Kind | Effect |
|---|---|
| `machine` | the piece moves to another worker; this machine is avoided for it |
| `gpu-memory` | the piece moves to a machine with more free GPU memory; the job's footprint gets a floor of what was free (×1.25) |
| `input` | the job itself is wrong; it fails with the reason, whatever the program's exit code |
| `note` | no failure: the message is shown with a job that passed, and with a piece that did |

`timeoutSec`, and `--timeout`, is per piece, not per job: each piece may take that long.

### Placement and the command

These plugin fields decide where a piece runs and what it gets:

- `resources.gpuMemMB`: free GPU memory a piece needs before anything has been measured. After that, Maison uses the
  measured peak ×1.25.
- `resources.encoderSessions`: hardware video encoder sessions (NVENC) a GPU piece opens. The piece goes only where
  the sessions open on the GPU now, by any program, leave room under the worker's `maxEncoderSessions` (default 8).
- `sendFolder` (default `true`): send the other files of a file parameter's folder, such as textures and linked
  files. `false` sends only the files named, which suits a video encode that needs only its video.
- `ownFolder` (default `false`): each run gets its own copy of the files sent, so the program may write among them.
  Without it, jobs that sent the same files share one folder. Files the program leaves in its copy aren't kept, and the
  result names them. Results go to `{out}`, which is also in the environment as `MAISON_OUT`.
- `outputSize` (default 1): the outputs' size as a multiple of the inputs'. It is used for the free-space check
  before placing: inputs plus outputs plus the worker's margin.
- `stream`, on a `file` or `args` parameter: the program reads that input where it is, by URL, a part at a time,
  instead of the worker copying it first. It applies only to files from 256 MB, and a sandboxed job gets a copy. It
  suits programs that read files by URL, such as FFmpeg, and a piece of a time split then reads only its slice.
- `idempotent` (default `false`): running a piece twice is harmless. A late piece may then be copied to an idle
  machine; the first result wins and the other copy is cancelled. Without it, no copies are made.

`expose` gives the plugin its own CLI command and MCP tool. It has these fields:

- `command`: `maison <command>` and the MCP tool of that name;
- `summary` and `description`: the help text, and the tool's text for agents;
- `positional`: which parameter is the first argument;
- `rest`: an `args` parameter that gets everything after `--`, as typed;
- `out`: the default output folder;
- `pictures`: the outputs are pictures to look at. AI apps then get a run's PNG files as one picture in the answer, and
  the command has `--sheet` and `--compare`;
- `unavailable`: how a refusal starts when no machine can run it, for service tools.

Core command names are reserved. Two plugins claiming one name is reported, and neither gets it. `maison plugin run
<name>` always works, whether or not `expose` is set.

## Splitting work into pieces

`split.by` lists the ways a plugin accepts work. The submitter picks one:

| Source | Given as | Piece gets | Example |
|---|---|---|---|
| `range` | `--frames 1-240` (or `--<units> 1-240`) | `{from}` `{to}` | frames of an animation |
| `list` | `--frames 1,5,9-12` | `{items}` | frames to redo, test names, seeds |
| `files` | `--files a.wav,b.wav` or a folder of input files | `{input}` | one encode per file |
| `time` | nothing: the input is measured first | `{start}` `{duration}` | segments of one long video |
| none | nothing | nothing | the plugin runs as one job |

Pieces are sized in three ways:

- At first, about `perSlot` pieces per free worker slot.
- Once the time per item is known on each machine, pieces of about `pieceSec` seconds.
- Never more than `maxPiece` items per piece.

These rules also apply to splits:

- `files` with `inputs: "piece"` sends each piece only its own files and any `file` parameters. With `"all"`, every
  piece gets every file.
- `outputs.perItem: true` means each item writes one file. A piece with fewer output files than items has failed,
  whatever its exit code.
- `split.each: true` runs the command once per item of a piece, a file at a time, with `{item}`, and for files
  `{input}` (one path) and `{stem}`. Progress counts the runs.
- `split.repoFiles: { include: [globs], exclude: [globs] }` on a `list` split runs the plugin on a repository. Sent
  with a pushed snapshot and no items, the coordinator lists the repository's files at that commit, and the matching
  ones are the items. `{name}` in a glob takes a parameter, as in `"{source}/**/*.cs"`. The client pushes the folder
  like `maison run`, and the job runs in it (`maison mutate tests/MyApp.Tests`; in MCP, `path`).
- `split.machines: true` on a `list` split over `split.param`, a string parameter without a default, makes one
  piece per machine. Its values are worker ids, and each piece is pinned to its machine.

With `split.machines`, and no values given, the pieces go to every online machine that can run the plugin. Machines
that take only pinned jobs (`placement: "on-request"`) run it only when named. A named machine that can't run it is
refused at once, saying why, and so is a name no worker has. The pieces' stages, such as the join, go to any machine
that can run them. The CLI and MCP ask for the machines with the parameter's own option (`--machines a,b`).

### Splitting by time

A plugin with `"time"` in `split.by` is split by time unless the submitter asks otherwise: `shards: {"time": false}`
runs it as one job. `split.of` names the file parameter, and `split.length` says how to measure it:

```jsonc
"length": {
  "tool": "ffprobe", "args": [..., "{target}"],
  "match": "^duration=(?<seconds>[\\d.]+)",     // the length
  "keyframe": "^pts_time=(?<t>[\\d.]+)",        // optional: every time a segment may start at
  "count": "^nb_read_packets=(?<count>\\d+)",   // optional: the joined result must have as many
  "quick": [..., "{target}"],                   // optional: the length from the header alone
  "describe": [..., "{target}"],                // optional: what the file carries, for `keep`
  "keep": [{ "match": "...: Audio: (?<codec>\\w+)", "what": "audio {codec}" }, ...],
  "scene": { "param": "cuts", "value": "scene", "args": [...], "match": "...", "keyframe": "..." }
}
```

The fields of `length` work like this:

- `describe` runs after the length step, and after the check's. Each `keep` pattern found in its output is a thing
  the input carries, with `what` filled from the match's named groups. The result must carry as many of each, or the
  check fails naming what is missing. `"must": false` only names it, with `why`: for something an encode can't
  carry.
- `scene` is another way to measure, used when the parameter `param` is `value`. It has its own args, and its
  `keyframe` reads every time a cut may land, such as FFmpeg's scene changes rather than keyframes.
- `split.pieceParam` names an integer parameter that fixes the piece size in seconds, such as FFmpeg's `segment`.
  Without it, pieces are sized for the pool.

The work then runs in stages, all in one group:

1. **Length.** The step runs once, on one machine with the tool. It fails the job if it prints no length. A streamed
   input that isn't on that machine yet, because it may still be being sent, is measured with `quick` when there is
   one. That reads the header, so the pieces start before the whole file has arrived. There are then no keyframes,
   so cuts fall at even times, and no count, so the check compares lengths.
2. **Pieces.** The seconds are sized like any items: pieces of about `pieceSec` once the time per second is known.
   Each cut moves to the nearest keyframe, and cuts landing on one keyframe merge. A piece gets `{start}`,
   `{duration}` and `{end}`. The last piece runs a second past the end, so rounding loses nothing.
3. **Join.** It runs once every piece has passed and its outputs are stored.
4. **Check.** The length step measures the joined result (`{target}`). It must match the input's count, and its
   length within 0.25 s or 0.1%. `join.check: false` turns the check off. `length.check` gives other arguments for
   this step: FFmpeg's plugin decodes the whole result, because counting packets doesn't see a segment whose stream
   doesn't fit the others. Output matching `length.bad`, such as decoder errors, fails the check, quoting the line.

With `-ss` before `-i` while transcoding, FFmpeg's seek is exact, and each segment starts with a keyframe of its own.
`plugins/ffmpeg-encode` (`maison encode`) is the built-in time split: its segments carry video only, and the join
adds the source's audio.

### Joining the pieces

A join works for any split, time or not. `join.command` runs once, on one machine, after every piece passed. It
gets the job's own input files, plus every piece's outputs under `.parts/<piece>/`, in order, as `{parts}`, `{list}`
and `{list:concat}`. `join.outputs` (globs) are the job's result. These fields change how it runs:

- `join.retry` lists failures to retry once with more arguments before the output, such as
  `{"match": "Subtitle codec mov_text .*not supported", "add": ["-c:s", "srt"]}`. The result says it did.
- `join.tool` may name another tool; the default is the plugin's. The join may run on any machine with that tool,
  and it is not held to the pieces' build.
- `join.note`: a regular expression for a line of the join's output. Group `note` of the last such line becomes the
  result's note, and its error when the join fails.
- `join.keepFailed: true`: a failed join's outputs are the job's result too, downloaded like a passed one. The join's
  outputs are kept whether it passed or failed.
- A plugin's `needs` that name the join's tool (`images:compare`) apply to the join. The pieces use those that name
  the plugin's tool.

`maison artifacts <group>` brings back only the joined result, not the pieces' outputs.

**Seams.** For time splits, `join.seams` scores the result against the input over `window` seconds around each seam,
frame by frame. Its `args` run once per seam, with `{target}` the result, and `{from}` and `{window}` the window.
`{from_pad}`, `{window_pad}` and `{pad}` give the same window in the input, widened by 3 frames each side, so the
score can find the alignment. `match` reads one frame's score (group `v`) in the series of one alignment (group
`a`). Each side of the seam takes its best series. When no one series fits both sides within `worse`, a frame
slipped. The check fails when the 4 frames at the seam are more than `worse` below the frames around them;
`scale: "db"` averages them as errors. The check then gets the input too, with the result under `.result/`,
streamed when it is big.

`join.seams.compare: {param, value}` adds a comparison when the job's `param` is `value`. The check also runs the
pieces' own command, with the pieces' encoder, over a window either side of each seam, so the seam is mid-stream. It
scores that the same way, and judges the seam's frames split against whole by the same `worse`. Such a check runs
only on a machine with that encoder.

**One encoder.** Pieces of one job run with one build of the tool. When every capability the job uses `provides` a
fact with a version, the job's identity is those versions rather than the build. FFmpeg's `libx264` provides `x264`
with its core, so two FFmpeg builds with the same x264 core share an identity. An install that worker.json names is
compared whole. In a time split, a GPU capability adds the GPU's model, and a machine that hasn't reported its GPU
waits for it.

### Tallies

`tally: { json, values, score? }` counts results across pieces, as mutation testing does
(`plugins/mutate-dotnet`, Stryker.NET). After each piece, the worker counts each distinct value at a dotted path of
a JSON file the run wrote under `{out}`, such as `files.*.mutants.*.status`. The coordinator sums the counts over the
pieces, and `score: { label, detected: [...], total: [...] }` makes one percentage. It is the verdict's second line,
marked "so far" while pieces are out:

```text
mutation score: 59.09 % (13 of 22; Killed 13, Survived 6, NoCoverage 3, Ignored 47)
```

Stryker reports a file outside a piece's own as Ignored, which no score counts, so summing over pieces gives what one
run over the whole project gives. Test results from split test jobs are summed by the coordinator the same way, so
neither needs a join.

## Choosing an install

A tool definition's `find` lists program names on PATH plus per-OS path patterns. In a pattern, `*` matches within
one folder name, and `%VAR%`, `$VAR` and `~` are expanded.

Every match is a separate install, and each is probed. Probes run under the worker's own account, as jobs do. A tool
definition has these probe fields:

- `version.match` reads the version.
- `version.fingerprint` patterns read the build identity, such as Blender's build hash. A fingerprint value longer
  than 40 characters, such as FFmpeg's configuration line, is shortened to a hash of it.
- `capabilities` are small real runs. A capability counts only when `expect` matches, and `explain` says what
  happened instead.
- `inventory` is one cheap run that lists what the install was built with (`ffmpeg -encoders`). A capability with
  `listed` runs its probe only when the inventory matches that pattern; otherwise it is "not built in".
- `provides` makes a capability stand for a fact. FFmpeg's `libx265` provides `x265`, with the version the probe
  reads, so `--needs x265>=3.5` is met by FFmpeg or by a standalone x265. Where the machine has the standalone
  program, its own install decides.
- `copy` names a folder of the definition that the probe gets a fresh copy of, as `{copy}` and its working folder,
  removed afterwards. It is for a tool that writes into what it is given: Godot imports the project it runs.
- `bench` is a GPU benchmark of a capability. It has `kind` (`render`, `encode` or `compute`), `args`,
  `timeoutSec`, a `score` pattern whose group `score` is the result (higher is faster; the last match counts) and
  its `unit`.
- `env` and `paths`: variables set for the tool's probes and the plugin runs that use it, and folders put first on
  PATH where they exist (`~/.dotnet/tools`). Stryker.NET runs as `dotnet stryker` with `DOTNET_ROLL_FORWARD=Major`,
  so its install is `dotnet` and its version is read from `dotnet tool list -g`.

The worker runs a `bench` where the capability passed, one at a time, only while the GPU has been idle for 2 minutes
and nothing of Maison's runs. It keeps the result until the install, the definition or the GPUs (names, drivers,
memory) change. A run another program disturbs is thrown away. Placing a job on that capability, such as a render
with OptiX or an encode with `h264_nvenc`, uses the score in place of the CPU score. [gpus.md](gpus.md) has more.

`worker.json` can add installs by path and name them:

```jsonc
"tools": {
  "blender": [
    { "path": "D:\\blender-nightly\\blender.exe", "name": "blender@nightly", "preferred": false }
  ]
}
```

The coordinator picks one install per piece and machine:

1. Keep installs that meet the plugin's `needs` and the job's needs. A need can be a version (`blender>=4.2`), a
   name (`blender@nightly`) or a capability (`blender:optix`).
2. Keep only installs whose fingerprint matches the job's, so frames from different builds never mix. A split job's
   fingerprint is chosen when it is submitted, before any piece runs. It is the one with the most slots (GPU slots
   for a GPU job) on online workers that can run it; ties go to a preferred install, then the newest version.
   Workers left out are named, as in "not used, another build of blender: ...".
3. Prefer `preferred`, then the newest version.
4. Resolve `choose` and `needs` enum values against that install's probed capabilities.

A plugin whose pieces' outputs stand alone, a file each with nothing joined or compared, sets
`split.sameBuild: false`. It may then run on any install that passes, and each result still names its install and
fingerprint. The worker checks the install again, by path and fingerprint, before it runs.

### Programs that ship with Maison

`find.maison: ["imgdiff.js"]` in a tool names a program that ships with the worker and runs with the worker's own
runtime. It is on every machine, whatever `findTools` says, but counts like any tool: its version and capability
probes must pass. Its probes run inside the worker, because the program exports `run(argv)`, so they don't slow a
worker's start. Jobs start it as a program of their own. `plugins/tools/images` is Maison's image comparison, built
this way.

`imgdiff` (`packages/worker/src/imgdiff.ts`) takes `--list FILE --out DIR [--tolerance N] [--max-diff PERCENT]
[--baseline MACHINE]`. The list names the pieces' files as `<name>@<machine>.png`, because a browser can't make
folders. It works like this:

- Each machine's screenshot is compared with the baseline machine's: the one named, else the first by name.
- A pixel differs when one of its channels (RGBA) differs by more than the tolerance (0-255).
- A comparison fails when more than max-diff percent of the pixels differ, when the sizes differ, or when a machine
  lacks a screenshot. It exits 1 when a comparison fails.
- It reads PNGs of every colour type and bit depth, except interlaced ones, up to 200 megapixels, with Node's zlib
  and no image library.

It writes these files:

- `<machine>/<name>.png` for every machine;
- `diff/<machine>/<name>.png` for each comparison with differing pixels: the baseline faded and the differing pixels
  red;
- `compare.json`: for each comparison, the pixels, how many differ, the percent, the worst difference and the box
  around the differences;
- a `MAISON_NOTE` line.

### Tools the helper provides

`helper: "screenshots"` in a tool, instead of `version` or `service`, is a tool that the machine's
[per-user helper](helper.md) provides (`plugins/tools/desktop`). The worker finds and probes nothing. The
coordinator counts a machine as having it while its helper is connected, has the feature on and passed its
self-test, and says why not otherwise.

A piece runs no program of the worker's. The plugin's `command`, filled in, reads `--out FILE --program PATH
[--settle MS] [-- ARGS...]`, and the worker asks the coordinator, which asks the helper (`plugins/screenshot-app`).
PATH is relative to the files sent, or a full path on the machine. In the files sent, a folder named like this
machine's .NET runtime id (`win-x64`, `osx-arm64`, `linux-x64`) is tried first, and on Windows so are `.exe`, `.cmd`
and `.bat`.

## Services: tools found over HTTP

Some programs run as a local HTTP server, not a command, so a job sends them requests; ComfyUI is one. A tool with
`service` instead of `version` is found by asking its API, never by running a program. These rules apply to it:

- It is looked for on `127.0.0.1:<port>` on every worker. `probeByDefault: false` uses only the URLs that
  `worker.json`'s `tools` lists.
- It is checked again every 30 s (`MAISON_SERVICE_CHECK_MS`) and reported like any install. Its `path` is the URL,
  and its version and fingerprint come from the reply.
- When it is missing or stops answering, the install goes away, and plugins that need it are refused with the
  plugin's `expose.unavailable` message ("no image generator available"). Nothing else changes.
- The server is reached only from the worker on its own machine, never from the LAN, so ComfyUI keeps listening on
  127.0.0.1.

```jsonc
{
  "schemaVersion": 1, "kind": "tool", "name": "comfyui",
  "description": "ComfyUI, a local image generation server",
  "service": {
    "port": 8188,
    // version and fingerprint: dotted paths in the reply (a number picks an array element)
    "probe": { "path": "/system_stats", "version": "system.comfyui_version",
               "fingerprint": ["devices.0.name", "system.pytorch_version"] },
    // a capability is a GET whose reply matches `expect`; the first named group is its detail
    "capabilities": {
      "checkpoint": {
        "description": "has a checkpoint", "path": "/object_info/CheckpointLoaderSimple",
        "expect": "\"ckpt_name\":\\s*\\[\\s*\\[\\s*\"(?<first>[^\"]+)\""
      }
    },
    // POST {prompt: <request>}; the id is at prompt_id
    "submit": { "path": "/prompt", "wrap": "prompt", "id": "prompt_id" },
    "poll": { "path": "/history/{id}", "done": "{id}.status.completed",
              "failed": { "path": "{id}.status.status_str", "equals": "error" },
              "reason": "{id}.status.messages.*.*.exception_message" },
    "files": { "list": "{id}.outputs.*.images.*", "ext": ".png",
               "path": "/view?filename={filename}&subfolder={subfolder}&type={type}" },
    "cancel": [{ "path": "/queue", "body": { "delete": ["{id}"] } },
               { "path": "/interrupt", "body": { "prompt_id": "{id}" } }]
  }
}
```

The `service` fields work like this:

- Paths in replies have dots between keys, `*` for every element or value, and `{id}` for the job's id.
- `submit` is a POST of the filled request, wrapped in `{ "<wrap>": ... }` when `wrap` is given. `id` is where the
  reply gives the job's id. Without `poll`, the submit reply itself holds the files.
- `poll` is a GET, every `everyMs` (default 500), until `done` has a value. `failed`, with `reason`, says it failed.
- `files`: each entry that `list` finds is fetched from `path`, with its fields filling the placeholders, or, with
  `base64`, read from the entry. Files are saved as `001-seed<seed><ext>`, `002-...`.
- `cancel`: requests POSTed in order on timeout or cancel. `{id}` in a body is the job's id.

An OpenAI-compatible image server plugs in the same way: `submit` to `/v1/images/generations` with no `poll`, and
`files` with `list: "data.*"` and `base64: "b64_json"`.

A plugin for a service tool has no `command`. It has these fields instead:

- `request`: a JSON file in the plugin folder, the request body. A string that is exactly `"{name}"` becomes the
  parameter's value with its type, so an int stays a number and ComfyUI's API-format workflows work as they are
  exported. A `WxH` value also gives `{name:w}` and `{name:h}`. `{seed}` is the image's seed.
- `repeat: { "count": "<int param>", "seed": "<int param>" }`: the request is sent `count` times, one at a time,
  each with the next seed, starting from the given seed or a random one. Each file and the job's result
  (`summary.made`) name their seed, so any image can be made again.
- `serves: "images"`: the plugin answers `POST /v1/images/generations` with prompt, n, size and response_format,
  plus Maison's own `negative_prompt`, `seed` and `steps`. The first such plugin a machine can run now is used.
- `resources.gpu: true` with `gpuMemMB`: a GPU job, placed only where that much GPU memory is free, counting other
  programs' use, and never beside another GPU job beyond `maxGpuJobs`.
- `expose.unavailable`: how a refusal starts when no machine has the service.

`plugins/image-generate` is the built-in one: SDXL text-to-image (`txt2img.json`, in ComfyUI's API format), exposed
as `maison generate-image` and MCP `generate_image`. To add another workflow, such as another model or an upscaler,
copy the folder, export the workflow from ComfyUI with "Save (API format)", and replace its values with
placeholders.

## Engine profiles

A model server is not a job: it is a long-running service that the gateway, summaries and `ask_local_model` send
requests to. An engine profile (`kind: "engine"`, `engine.jsonc`) says where it listens by default and how to read
it without ever making it load a model. The built-in ones are in `plugins/engines/`. A profile with the same name in
`<data>/config/plugins/` or a `definitions` folder replaces it on that machine. Engine profiles are read from the
built-in, user and `definitions` folders only, never from a repository. This is Ollama's:

```jsonc
{
  "schemaVersion": 1, "kind": "engine", "name": "ollama",
  "description": "Ollama (OpenAI-compatible at :11434/v1)",
  "port": 11434, "base": "/v1",            // the OpenAI API root on 127.0.0.1
  // probeByDefault (default true): looked for on every worker;
  // false for shared ports (8080, 8000, 5000)
  "loaded": { "how": "list", "path": "/api/ps", "items": "models", "id": "name" },
  "info": { "from": "loaded", "contextLength": ["context_length"] }
}
```

A profile with `probeByDefault: false` is probed only when the owner names the engine in `llmServers`. The other
fields work like this:

- `loaded.how` says how Maison tells a model is loaded. `list` reads the engine's own list: `path` from the server
  root, the array `items` and each entry's `id`, optionally only entries `when` a field equals a value, as LM
  Studio's `state: "loaded"`. `all` means whatever `/models` lists is loaded, as in KoboldCpp and vLLM. `gpu` means
  it isn't reported: a model is loaded when the server's processes hold GPU memory, and only the pinned or only
  listed model counts.
- `info`: fields (dotted paths) for `contextLength`, and rules for `tools`, `vision` and `embeddings`, such as
  `{ "field": "capabilities", "includes": "tool_use" }` or `{ "field": "type", "equals": "vlm" }`. They are read
  from the `/models` entries or the loaded list's entries.
- `relay`: the only paths under the API root that Maison relays to the engine. The default is `/models`,
  `/chat/completions`, `/completions` and `/embeddings`.
- `summaryParams`: extra fields for AI summaries, such as `reasoning_effort: "none"`, so a reasoning model doesn't
  think at length.
- `optionalParams`: fields a server may refuse. They are dropped, and remembered, when it does.

## Build adapters

A build toolchain is a file too: `kind: "adapter"`, `adapter.jsonc`, one folder each. The built-in ones are in
`plugins/adapters/`: dotnet, node, go, rust and python. The owner adds more in `<data>/config/plugins/` or a folder
named in `definitions`. An adapter goes on each worker that should offer it, and on the CLI machine for `maison run`
with no type. A repository can't bring one. The adapter's `name` is the job type (`--type`). It has these fields:

- `detect`: a shell command for the versions (none means not installed), and optional related tools such as pnpm
  and pytest. The dotnet adapter also lists the folders to look for more installs in;
- `infer`: markers that make `maison run` with no type pick it, lowest `priority` first;
- `prepare` and `actions`: shell commands as pieces, with `{var}`, `{var:q}` and `if` pieces as in plugins;
- `env`: variables for every build job, with `{cache}` the worker's cache folder;
- `results`: report formats read from `{resultsDir}` (`trx`, `junit`);
- `caches`: the folders it fills under `{cache}`;
- `project`: a built-in helper (`dotnet`, `node`) for what a file can't say well. A helper only adds variables; the
  commands stay in the file.

In `prepare` and `actions`, `{"if": "seatbelt"}` is true when the job runs in macOS's sandbox. An action's
`sandbox: { needs, why }` says what a sandboxed run of it needs besides a sandbox, such as `["sandbox=bwrap"]`, and
why, for the refusal when no machine has it. The dotnet adapter's `test` has one. [adapters.md](adapters.md) has the
fields in full and a worked example.

## Config files

`coordinator.json`, `worker.json` and `helper.json` use the same rules as definitions: JSONC, `schemaVersion`, a
schema in `schemas/`, migrations with `.bak` copies, and refusal of newer files.

Defaults stay in code and are not written into the file, so changing a default later reaches existing installations.
Maison writes a config file only when it is created, and when tokens are missing and Maison generates them, with a
`.bak` copy first. [settings.md](settings.md) describes the settings themselves. These fields belong to the
definitions on this page:

- `approvedPlugins`, in `coordinator.json`: repository plugins approved to run, as shown under
  [Repository plugins](#repository-plugins).
- `definitions`, in `coordinator.json` or `worker.json`: more folders to read definitions from.
- `tools`, in `worker.json`: installs added by path, as shown under [Choosing an install](#choosing-an-install).
- `backOff`, in `worker.json`: when to hold back new pieces because of other programs' load.
- `jobEnv.pass`, in `worker.json`: environment variable names or prefixes (`MY_TOOL_*`) that plugin jobs may see on
  top of the base allowlist.

`backOff` has these fields:

- `thresholdPct` (default 30): when other programs' average CPU or GPU load goes above this, no new pieces start;
- `windowSec` (default 60): how long that average runs over;
- `resumeSec` (default 120): how long the load must stay at or below the threshold before pieces start again.

The base allowlist is PATH, the temp and home folders, the locale and GPU driver variables. Plugin jobs and probes
don't inherit the worker's full environment.

## The Blender plugin in full

Maison's core contains nothing Blender-specific. Blender's details live entirely in two folders and their Python
helpers (`render.py`, `probe.py`). The core has no `render` job type: `maison render` and the MCP tool `render` are
generated from `expose`. This is `plugins/blender-render/plugin.jsonc`:

<!-- prose-ok-start: the shipped plugin, quoted as it is; its strings and patterns can't be wrapped -->
```jsonc
{
  "$schema": "../../schemas/definition.schema.json",
  "schemaVersion": 1,
  "kind": "plugin",
  "name": "blender-render",
  "description": "Render frames of a .blend file with Blender, in pieces across every machine that can, and gather the frames into one folder.",
  "expose": {
    "command": "render",                       // maison render scene.blend --frames 1-120; MCP tool "render"
    "summary": "Render frames of a Blender scene across the pool",
    "description": "... (text for agents) ...",
    "positional": "scene",
    "out": "renders",
    "pictures": true
  },
  "idempotent": true,                          // a piece only writes its own frames
  "tool": "blender",
  "params": {
    "scene":  { "type": "file", "required": true, "ext": [".blend"],
                "description": "The .blend file, as a path inside the files sent" },
    "engine": { "type": "string", "pattern": "^[A-Z][A-Z0-9_]{1,39}$",
                "description": "Render engine (CYCLES, ...); default: the scene's own" },
    "device": {
      "type": "enum",
      "values": ["GPU", "OPTIX", "CUDA", "HIP", "ONEAPI", "METAL", "CPU"],
      "default": "GPU",
      "needs": { "OPTIX": "optix", "CUDA": "cuda", "HIP": "hip", "ONEAPI": "oneapi", "METAL": "metal" },
      "choose": { "GPU": ["OPTIX", "CUDA", "HIP", "ONEAPI", "METAL"] },
      "gpu": ["OPTIX", "CUDA", "HIP", "ONEAPI", "METAL"],
      "description": "Cycles device: ... (OptiX where the probe passed, else CUDA, HIP, oneAPI or Metal)"
    },
    "format": { "type": "string", "pattern": "^[A-Z][A-Z0-9_]{1,19}$",
                "description": "Image format; default: the scene's own" }
  },
  "split": { "by": ["range", "list"], "unit": "frame", "units": "frames", "pieceSec": 20, "perSlot": 8 },
  "command": [
    "-b", "{scene}",
    { "if": "engine", "then": ["-E", "{engine}"] },
    "--python", "{def}/render.py",             // sets the device; reports missing files and unusable devices
    "-o", "{out}/frame_####",
    { "if": "format", "then": ["-F", "{format}"] },
    { "split": { "range": ["-s", "{from}", "-e", "{to}", "-a"], "list": ["-f", "{items:,}"],
                 "none": ["-a"] } },
    "--", "{device}"
  ],
  "outputs": { "globs": ["**"], "perItem": true },
  "progress": { "item": "(?:^|\\| )Saved: '(.+)'" },
  "failures": [
    { "match": "^MAISON_MISSING (?<file>.+)$", "kind": "input",
      "message": "the scene uses a file that was not sent (or is not where it looks): {file}" },
    { "match": "^MAISON_NODEVICE (?<device>.+)$", "kind": "machine", "message": "no usable {device} device" },
    { "match": "(?i)out of (gpu |device |video )?memory|cuMemAlloc|System is out of GPU",
      "kind": "gpu-memory", "message": "GPU out of memory: {0}" },
    { "match": "(?i)CUDA error|OPTIX_ERROR|OptiX error|illegal address|device lost|failed to create (cuda|optix) context",
      "kind": "machine", "message": "GPU failure: {0}" }
  ],
  "timeoutSec": 21600,
  "resources": { "gpuMemMB": 3072 }
}
```
<!-- prose-ok-end -->

This is `plugins/tools/blender/tool.jsonc`:

<!-- prose-ok-start: the shipped tool, quoted as it is; its patterns can't be wrapped -->
```jsonc
{
  "$schema": "../../../schemas/definition.schema.json",
  "schemaVersion": 1,
  "kind": "tool",
  "name": "blender",
  "description": "Blender, run headless (blender -b). ...",
  "find": {
    "names": ["blender"],
    "windows": ["%ProgramFiles%\\Blender Foundation\\Blender*\\blender.exe",
                "%LOCALAPPDATA%\\Programs\\Blender Foundation\\Blender*\\blender.exe"],
    "macos":   ["/Applications/Blender*.app/Contents/MacOS/Blender",
                "~/Applications/Blender*.app/Contents/MacOS/Blender"],
    "linux":   ["/usr/bin/blender", "/usr/local/bin/blender", "/snap/bin/blender",
                "/opt/blender*/blender", "~/blender*/blender"]
  },
  "version": {
    "args": ["-b", "--factory-startup", "--version"], "timeoutSec": 60,
    "match": "^Blender (?<version>\\d+\\.\\d+(?:\\.\\d+)?)",
    "fingerprint": ["build hash: (?<hash>[0-9a-f]+)"]
  },
  "capabilities": {
    "optix": {
      "description": "Cycles renders on an NVIDIA GPU with OptiX",
      "args": ["-b", "--factory-startup", "--log-level", "2", "--log", "cycles.*",
               "--python", "{def}/probe.py", "--", "OPTIX", "{tmp}"],
      "timeoutSec": 180,
      "expect": "Path tracing on:\\s*(?<gpu>.+?) \\(OptiX\\) \\[[^\\]]*_OptiX\\][\\s\\S]*MAISON_RENDERED",
      "explain": "Path tracing on:\\s*(.+)",
      "gpu": true,
      // a fixed scene rendered after a warm-up, timed (about 4 s on any GPU)
      "bench": {
        "kind": "render",
        "args": ["-b", "--factory-startup", "--python", "{def}/bench.py", "--", "OPTIX"],
        "timeoutSec": 600,
        "score": "^MAISON_BENCH (?<score>[\\d.]+)",
        "unit": "Mpx samples/s"
      }
    },
    "cuda": { "...": "the same with CUDA" },
    "hip": { "...": "and with HIP, oneAPI and Metal" }
  }
}
```
<!-- prose-ok-end -->
