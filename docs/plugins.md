# Plugins: work split across machines

This page is for anyone who renders, encodes or runs other work split across the pool, and for anyone who wants to
teach Maison a new program. After reading it you can run a plugin, read where its pieces ran and why, and write a
tool and a plugin of your own.

Two guides go through a first one with pictures: [render a Blender scene](how-to/render-with-blender.md) and
[teach Maison a new job](how-to/make-your-own-plugin.md). This page has the details.

A **plugin** is a kind of job: which program runs, its parameters, the command line, how the work is split across
machines, what comes back, and what a failure means. A Blender render of 400 frames is one plugin job: the
coordinator cuts it into small pieces and hands each one to a free machine that can run it.

## Run a plugin

These commands run plugins and bring their results back:

```bash
maison plugin list                             # plugins, their parameters, and where each can run
maison render scene.blend --frames 1-400       # the same as: maison plugin run blender-render ...
maison render shots/a.blend --frames 1-240 --engine CYCLES --device OPTIX --out out/a
maison plugin run blender-render --param scene=a.blend --frames 1-120 \
  --needs blender@nightly
maison artifacts g-1234abcd -o frames          # all outputs of a split job in one folder, again
maison cancel g-1234abcd                       # stops every piece
```

A plugin with `expose` gets a command and an MCP tool of its own: the Blender plugin is `maison render` and the
MCP tool `render`. `maison plugin run NAME` always works, and the MCP tool `run_plugin` does the same.

Maison ships these plugins in `plugins/`:

- `blender-render` renders frames with Blender ([below](#blender)).
- `blender-script` runs a Python script in Blender with `maison blender` ([below](#blender-scripts)).
- `ffmpeg`, `ffmpeg-encode` and `audio-transcode` encode audio and video ([media.md](media.md)).
- `image-generate`, `screenshot-web`, `screenshot-app` and `lora-train` make images, compare screenshots and
  fine-tune a model ([media.md](media.md)).
- `godot-export` exports a Godot project for Windows, Linux, macOS and the Web, each target on a machine whose
  templates passed a test export ([godot.md](godot.md)).
- `container-image` builds a Containerfile for amd64 and arm64, each natively, and joins them into one checked
  multi-arch image ([containers.md](containers.md#multi-arch-images)).
- `release-aot` publishes a .NET program for several targets with `maison release` ([containers.md](containers.md)).
- `apple-app` builds a Swift package as a signed `.app` in a checked `.dmg` ([apple.md](apple.md)).

`maison plugin list` shows every plugin the coordinator loaded, with its parameters.

## Blender

`plugins/blender-render` renders a frame range across the pool. A GPU counts only after the probe renders a 32x32
Cycles image on it, as the service account, and Cycles says it rendered there. A silent fall-back to the CPU does not
count. `--device GPU`, the default, uses the first of these that passed: OptiX, CUDA, HIP for AMD, oneAPI for Intel and
Metal on a Mac.

Paths inside the .blend must be relative, such as `//textures/x.png`. In Blender, use File > External Data > Make
Paths Relative. A file the scene uses that wasn't sent fails the render before any frame, naming the file. The
brushes and nodes that come with Blender don't have to be sent: each machine uses its own.

## Blender scripts

`maison blender SCRIPT.py -- ARGS` runs a script in Blender on one machine, without a window and with Blender's factory
settings. The script runs on the processor: no graphics card is reserved for it. It gets a copy of the files sent, so it
may write among them, but only what it writes to the folder in `MAISON_OUT` comes back. An error fails the job with the
script's file and line, and isn't tried on another machine. The folder that `--out` names is sent too when it is among
the files, so a script may read there what it then replaces.

`maison render SCENE --from ID` renders a scene that a job or group kept. The files stay on the pool. `--from` works
with each plugin that is given a file, except those that change it (`ownFolder`) and `maison ffmpeg`.

On a pool that sandboxes other people's jobs, their Blender scripts run in the sandbox. A Blender in a home folder can't
be read there until the worker's `sandboxReadable` names its folder.

## How a plugin job runs

### Inputs and disk space

The folder of the first file parameter, or `--inputs DIR`, is sent by content hash. Files the coordinator already
has are not sent again, so after you change one object only the .blend goes. Workers fetch only what they lack. A
plugin split by files with `"inputs": "piece"` sends each piece only its own files.

These files are skipped: `.git`, `*.blend1`, `__pycache__`, `node_modules`, `.DS_Store` and `Thumbs.db`.

Inputs have no size cap but the coordinator's free space; the 200 MB limit is for repository snapshots. A file goes
in 1 GB pieces, and a broken connection goes on from where it stopped. After a failure, run the same command again:
what arrived stays for a day. Above 256 MB in all, a job is submitted as soon as its files' send has begun, and runs
while the rest arrives. Workers read a file as it comes in. The coordinator holds a file's last byte until the whole
file matches its hash, and a file that comes in wrong cancels the jobs reading it, naming the file.

The coordinator keeps inputs in `maison-data/assets/` for `assetRetentionDays` after their last use, 30 by default.
The copies it makes of a split's outputs, for the join and the check, go after `artifactRetentionDays`, 7 by default.
Workers cache them by hash in `<worker data>/worker/assets/`, up to `assetCacheMB` (20480 by default) and for
`assetCacheDays` (14 by default).

A job goes only to a machine whose work folder has room for three things: its input files, an estimate of its
outputs, and the worker's own margin. The estimate is as big as the inputs, or the plugin's `outputSize` times
that. The margin is `minDiskFreeMB` in worker.json, 2 GB by default. When no machine has room, a plugin job is
refused, and other jobs wait and say so, naming each machine's free space. A job that still runs out of space fails
with "the work folder on X ran out of space". A `worker:` file isn't counted, because nothing is copied, and its
outputs have no estimate ([media.md](media.md#files-already-on-a-worker)).

### Placement

The coordinator is the only dispatcher. It cuts the work into many small pieces: about `perSlot` per slot at first,
8 for Blender, and about `pieceSec` each once it knows the time per item. It hands the next piece to whichever
suitable machine has a free slot, so faster or idler machines do more. `--chunk N` fixes the size.

Late in a job of a plugin marked `idempotent`, as Blender is, a piece that will clearly finish sooner elsewhere is
copied to an idle machine. The first copy to finish wins, and the other is cancelled.

A GPU piece goes only where enough GPU memory is free: the plugin's `resources.gpuMemMB` at first, then the job's
measured peak plus a quarter. A piece that runs out of GPU memory moves to a machine with more free, and the job is not
placed again on a machine with that little. When no machine that is on has a larger GPU, the job fails.
GPU benchmarks also guide placement ([gpus.md](gpus.md#benchmarks-by-kind)).

Nothing needs a worker named. Use `--worker` only when you must have that machine.

A piece moves to another worker when its worker stops or goes offline, or when its GPU fails with out of memory or
a lost device. A real failure, such as a missing texture or a Python error, fails the job and names the piece.
Pieces not yet started are then not run.

### Backing off for the user

Each worker runs one lightweight sampler that measures load per process and leaves out Maison's own process trees.
On Windows it reads the "GPU Engine" and "GPU Process Memory" performance counters, for any vendor. On Linux it reads
`nvidia-smi pmon`, the kernel's DRM client statistics (Intel, AMD and others) and /proc. On macOS it reads `ps` and
the GPU's own utilization ([gpus.md](gpus.md#live-load-every-vendor)).

When other programs' CPU or GPU load averages over 30% for the last minute, such as a game or a Blender started by
hand, the worker takes no new pieces. After 2 minutes at or below that, it takes them again. Running pieces finish,
and nothing else is stopped. `backOff: {thresholdPct, windowSec, resumeSec}` in worker.json changes the rule.

### Workers that share a machine

A worker in WSL, a container or a VM names the worker of the machine it runs on: `"sharesHardwareWith": "pc-1"` in
its worker.json. The two then share that machine's slots: at most the larger of their `maxConcurrentJobs` run across
both, and a job that waits for that says so.

While the guest runs Maison jobs, its VM counts as Maison's load on the host, not as other programs. The VM is
`vmmem` or `vmmemWSL` on Windows, and Podman's or Docker's VM on a Mac. When the guest runs nothing, its VM counts
like any program, since someone may be using it.

### Job environment

Plugin jobs and probes see a fixed allowlist of the worker's environment, not all of it: PATH, the temp and home
folders, the locale and GPU driver variables. `jobEnv: {pass: ["MY_TOOL_*"]}` in worker.json adds names or prefixes.

### Progress and results

`maison render` prints the items done every few seconds. At the end it prints the verdict with one line per piece.
Then `where:` lists each machine, how many items it did and why it was picked, and `not used:` says why not.
`maison job g-...` and the dashboard's group page show the same while the job runs. The dashboard also shows each
machine's CPU, memory, GPU and GPU memory bars, and "backing off" with the reason.

`--wait SEC`, or `wait` in the MCP tool `run_plugin`, returns early with the group id. Each piece may take the
plugin's `timeoutSec`: 6 h for Blender, and `--timeout` raises it to at most 48 h. Outputs land in one folder:
`--out`, by default `./<plugin>-out`, or `./renders` for `maison render`.

### Splitting any job

Any job can be split the same way. `POST /api/jobs` takes `shards: {frames: "1-400"}`, `{items: [...]}` or, for a
plugin, `{files: [...]}`, with `size`. The command of a job with a type and action sees `MAISON_SHARD_INDEX`,
`MAISON_SHARD_COUNT`, `MAISON_SHARD_START`, `MAISON_SHARD_END` and `MAISON_SHARD_ITEMS`, and has `{start}`, `{end}`
and `{items}` replaced.

## Installs and needs

Every install a worker finds is reported on its own, with its version, build fingerprint and the capabilities its
probes proved. `maison worker list --json` shows them under `tools`. Add an install by path in worker.json:

```jsonc
"tools": {
  "blender": [{ "path": "D:/blender-nightly/blender.exe", "name": "nightly", "preferred": true }]
}
```

`"findTools": false` turns off the search for installs. One install per tool is preferred: the one marked, else the
newest.

Needs pick by tool, install, version or capability: `blender`, `blender>=5`, `blender@nightly` or
`blender:optix`. A split job mixes only installs with the same fingerprint, and the result names the workers left
out. Results say which install ran, in `summary.ran`.

## Run your own script

A script that works on one file at a time can work on hundreds of files at once, on all your machines. You need the
script and a short file that says how to start it. Nothing is installed on the machines, and Maison isn't updated.
The script can be in Python, JavaScript or shell. Each machine needs the language itself: every machine of a pool has
Node and a shell, and most have Python 3.

1. In your project, make a folder for plugins, and create one in it:

   ```bash
   mkdir -p .maison/plugins
   cd .maison/plugins
   maison plugin new contact-sheet
   ```

   The new folder has two files that already work. `run.py` writes the size and the checksum of one file. `plugin.jsonc`
   describes the plugin.

2. Put your own work in `run.py`. It is started once for each file, with the file and a folder for the results. Every
   file it writes to that folder comes back to you.

3. Change `plugin.jsonc` to match: what the plugin does, and what a person can choose.

4. Check it. This finds mistakes such as a misspelled name, and starts nothing:

   ```console
   $ maison plugin check contact-sheet
   contact-sheet is ready. It runs Python, once for each file.
   Run it: maison contact-sheet --files FILES
   The pool's owner approves it the first time, on the dashboard.
   ```

5. Go back to the project's top folder and run it:

   ```bash
   cd ../..
   maison contact-sheet --files photos
   ```

   The first time, Maison refuses it, because a plugin can run any program on every machine. The pool's owner approves
   it on the dashboard, under Settings, Jobs. A plugin whose files change needs approval again.

6. Run the same command again. The files are spread over the machines, and the results come back to one folder:

   ```console
   $ maison contact-sheet --files photos
   passed: contact-sheet: 3 files in 3 pieces (mac-mini 2 files, studio-pc 1 file) in 0.2 s
     1  files beach.jpg  passed on mac-mini in 0 s  j-34e7aa4ec0
     2  files boat.jpg  passed on studio-pc in 0 s  j-d567b9e942
     3  files market.jpg  passed on mac-mini in 0 s  j-770c2629aa
   ```

Commit the folder with the project, and everyone who works on it has the command.

This is the new `plugin.jsonc`:

```jsonc
// A plugin: a kind of job that Maison can run on any machine of the pool.
// Every field is described in Maison's docs/file-format.md.
{
  "schemaVersion": 1,
  "kind": "plugin",
  "name": "contact-sheet",
  // What it does, for people and for AI apps.
  "description": "Write the size and the checksum of each file.",
  // The command: maison contact-sheet --files photos/
  "expose": { "command": "contact-sheet", "summary": "The size and checksum of each file" },
  // The program: python-script, node-script or shell-script for a script of your own, or one that
  // Maison knows, such as ffmpeg or blender.
  "tool": "python-script",
  // What a person can choose. This one is --hash on the command line, and {hash} below.
  "params": {
    "hash": {
      "type": "enum",
      "values": ["sha256", "sha1", "md5"],
      "default": "sha256",
      "description": "The kind of checksum"
    }
  },
  // One run for each file, spread across the machines. Any version of Python will do.
  "split": {
    "by": ["files"], "unit": "file", "units": "files",
    "each": true, "inputs": "piece", "sameBuild": false
  },
  // What follows the program: {def} is this folder, {input} the file, {out} the results' folder.
  "command": ["{def}/run.py", "{input}", "{out}", "--hash", "{hash}"],
  // The files that come back.
  "outputs": { "globs": ["**"] }
}
```

For a script in JavaScript, set `tool` to `node-script` and start the command with `{def}/run.mjs`. For a shell script,
use `shell-script` and `{def}/run.sh`; on Windows it runs in the shell that comes with Git. Save shell scripts with LF
line endings. A script can use only what is on the machine it runs on, so a Python package it imports must be installed
on each one.

## Write your own tools and plugins

The rest of this page teaches Maison a new program and a new kind of job, with a worked example: thumbnails of many
images, made with ImageMagick across the pool. The full reference for every field is
[file-format.md](file-format.md); this is the path through it.

### The pieces

A plugin job is built from these kinds of definitions:

- A **tool** (`tool.jsonc`) is a program Maison finds on each machine: where to look, how to read its version, and
  its **capabilities**. A capability is a small real run that proves what the program can do there: a test resize,
  a test encode, a test render. A machine has a capability only if its run printed what was expected, so placement
  never guesses.
- A **plugin** (`plugin.jsonc`) is a kind of job, as above. A plugin with `expose` becomes a `maison` command and an
  MCP tool of its own.
- An **engine** (`engine.jsonc`, [file-format.md](file-format.md#engine-profiles)) is a model server reached over
  HTTP ([models.md](models.md)).
- An **adapter** ([adapters.md](adapters.md)) teaches `maison run` a build system.

Definitions share one format with coordinator.json and worker.json: JSON with comments, a `schemaVersion`,
migrations, and JSON Schemas in `schemas/`.

### Where the files go

Maison reads definitions from these places, in this order:

1. `plugins/` in Maison itself;
2. `<data>/config/plugins/` on a machine;
3. a folder named in `"definitions"` of `coordinator.json` and `worker.json`, such as a shared folder for the whole
   pool.

The coordinator needs the plugin, and each worker needs the tool definition. Both sides must have the same files: a
job names the plugin's content hash, and a worker with another version refuses it
([file-format.md](file-format.md#where-files-live)).

A repository can bring plugins, but not tools, in `<repo>/.maison/plugins/<name>/plugin.jsonc`. `maison plugin run
<name>` runs one in that repository once the owner has approved it in coordinator.json:
`"approvedPlugins": [{"repo": "...", "plugin": "...", "hash": "..."}]`. Until then the job is refused with the
exact entry to add, and a changed plugin needs approving again
([file-format.md](file-format.md#repository-plugins)).

### The worked example: a tool

`samples/definitions/tools/magick/tool.jsonc`:

<!-- prose-ok-start: the sample file exactly as it is; test/state/plugins-guide.test.mjs compares them -->
```jsonc
// ImageMagick, the worked example of docs/plugins.md: found on PATH or in its usual folders, its version read, and
// two capabilities proven by small real runs.
{
  "$schema": "../../../../schemas/definition.schema.json",
  "schemaVersion": 1,
  "kind": "tool",
  "name": "magick",
  "description": "ImageMagick 7 (the magick command). Counts only after a test resize gave the expected size.",
  "find": {
    "names": ["magick"],
    "windows": ["%ProgramFiles%\\ImageMagick-7*\\magick.exe"],
    "macos": ["/opt/homebrew/bin/magick", "/usr/local/bin/magick"],
    "linux": ["/usr/bin/magick", "/usr/local/bin/magick"]
  },
  "version": {
    "args": ["-version"],
    "timeoutSec": 30,
    // "Version: ImageMagick 7.1.1-43 Q16-HDRI x64 ..."
    "match": "Version: ImageMagick (?<version>\\d+\\.\\d+\\.\\d+)"
  },
  "capabilities": {
    "resize": {
      "description": "resizes images: a 64x48 gradient made and resized to 32x24",
      "args": ["-size", "64x48", "gradient:", "-resize", "32x24", "-format", "%wx%h\\n", "info:"],
      "timeoutSec": 30,
      "expect": "^32x24$",
      "explain": "(?i)(magick: [^\\n]*)"
    },
    "webp": {
      "description": "writes WebP: a small image written as WebP and read back",
      "args": ["-size", "8x8", "xc:red", "-write", "{tmp}/maison-probe.webp", "+delete", "{tmp}/maison-probe.webp", "-format", "%m %wx%h\\n", "info:"],
      "timeoutSec": 30,
      "expect": "^WEBP 8x8$",
      "explain": "(?i)(no encode delegate[^\\n]*|magick: [^\\n]*)"
    }
  }
}
```
<!-- prose-ok-end -->

The fields work like this:

- `find`: names on PATH first, then the usual install folders per OS, with wildcards allowed. `worker.json` can add
  installs by path and give them names (`"tools": { "magick": [ { "path": "D:\\im\\magick.exe" } ] }`).
- `version.match`: a pattern whose group `version` is the version. `magick>=7.1` in `--needs` compares it.
- Each capability runs the program with `args` and passes only if `expect` matches what it printed. When it fails,
  `explain`'s first group says why, and that is what `maison worker list` shows (`webp: no encode delegate ...`).
  `{tmp}` is a fresh folder for the probe, and `{def}` the definition's own folder, for test files you ship with it.
- Make each probe a real, small piece of the work. A capability that only lists a feature is no proof that it
  works on that machine, where a library, a driver or a licence may be missing. Keep it to seconds; `cacheHours`
  keeps a slow probe's result between restarts.
- For a GPU capability, add `"gpu": true`, and a `bench` to measure it while the GPU is idle
  ([gpus.md](gpus.md#benchmarks-by-kind)).

### The worked example: a plugin

`samples/definitions/plugins/image-thumbnails/plugin.jsonc`:

<!-- prose-ok-start: the sample file exactly as it is; test/state/plugins-guide.test.mjs compares them -->
```jsonc
// Thumbnails of many images, spread across the pool: `maison thumbnails --files photos/ --size 320x320`.
// The worked example of docs/plugins.md.
{
  "$schema": "../../../../schemas/definition.schema.json",
  "schemaVersion": 1,
  "kind": "plugin",
  "name": "image-thumbnails",
  "description": "Make a thumbnail of each image in a list or folder, the images spread across the pool.",
  "expose": {
    "command": "thumbnails",
    "summary": "Thumbnails of many images across the pool",
    "description": "Make a thumbnail of each image (a list of files or a folder), fitting within --size and written as JPEG, PNG or WebP with the input's name. When it has passed, call fetch_artifacts with the id to get them.",
    "out": "thumbnails"
  },
  "idempotent": true,
  "tool": "magick",
  "needs": ["magick:resize"],
  "params": {
    "size": { "type": "string", "pattern": "^\\d{1,4}x\\d{1,4}$", "default": "320x320", "description": "The box each thumbnail fits in, e.g. 320x320" },
    "format": {
      "type": "enum",
      "values": ["jpg", "png", "webp"],
      "default": "jpg",
      "needs": { "webp": "webp" },
      "description": "The thumbnails' format"
    },
    "quality": { "type": "int", "min": 1, "max": 100, "default": 85, "description": "JPEG and WebP quality" }
  },
  // One image per run; each machine fetches only its own images. Any ImageMagick may take some (sameBuild false).
  "split": { "by": ["files"], "unit": "image", "units": "images", "each": true, "sameBuild": false, "inputs": "piece", "pieceSec": 20, "perSlot": 8 },
  "command": ["{input}", "-auto-orient", "-thumbnail", "{size}", "-strip", "-quality", "{quality}", "{out}/{stem}.{format}"],
  "outputs": { "globs": ["**"] },
  "failures": [
    { "match": "no decode delegate for this image format", "kind": "input", "message": "not an image ImageMagick can read: {0}" }
  ],
  "timeoutSec": 1800
}
```
<!-- prose-ok-end -->

The fields work like this:

- `tool` and `needs`: the plugin runs `magick`, only where its `resize` capability passed.
- `params` become command options (`--size`, `--format`, `--quality`) with checked values. A value's `needs` adds
  a capability for that value only: `--format webp` goes only to machines whose WebP probe passed.
- `split`: `files` gives each piece some of the input files, and `each` runs the command once per file, with
  `{input}` and `{stem}`. `inputs: "piece"` sends each machine only its own files. `sameBuild: false` lets any
  ImageMagick take a piece; use true where pieces must match, such as video segments joined later. `pieceSec` and
  `perSlot` size the pieces. Other splits are frame ranges, items and time segments
  ([file-format.md](file-format.md#splitting-work-into-pieces)).
- `command`: the arguments, run without a shell, with placeholders and conditions
  ([file-format.md](file-format.md#templates-and-placeholders)). `{out}` is the piece's output folder, and
  `outputs.globs` picks what is kept. A plugin can also join its pieces' outputs in a final stage, as
  `maison encode` does ([media.md](media.md#one-long-video-split-by-time)).
- `failures` turns a known message into a clear verdict. `input` means the file is the problem, so the piece isn't
  retried elsewhere.
- `idempotent: true` lets Maison run a slow piece a second time elsewhere and keep the first result.

Run it:

```sh
maison thumbnails --files photos/ --size 320x320 --format webp
maison plugin run image-thumbnails --files photos/ --param size=320x320   # the same, by name
```

The result says how many images went where and why. `maison artifacts`, or the MCP tool `fetch_artifacts`, brings
the thumbnails back.

### Check your definitions

These show whether a definition loaded and works:

- `maison plugin check DIR` reads a plugin's folder on your computer and names every mistake it finds.
  It knows the programs that come with Maison, so it reports a tool you described yourself as unknown.
- `maison plugin list` shows the plugins the coordinator loaded. A definition with a problem is named in the
  coordinator's log (`definitions: ...`) and left out.
- `maison worker list --hardware` and the worker's log show each tool found, its version and each capability with
  its reason. `maison worker rescan ID` probes again.
- The JSON schema, `schemas/definition.schema.json`, named by `$schema`, gives an editor completion and checks.
- A test like `test/state/plugins-guide.test.mjs` runs a definition against a stand-in program that answers as the
  real one does, so a plugin can be tested on any machine.

### Rules for definitions shared with others

A definition that others will use follows these rules:

- Nothing is specific to one setup: no host names, user names, paths of your own or product names of your project.
- Probes are small, real and harmless: no network, no installs, no writes outside `{tmp}`, and nothing that loads
  a model or contacts a server you didn't name.
- A capability's `description` names what it proves, as the user will read it next to a machine.
- Tools are the user's own installs. A plugin drives a program; it doesn't ship or download it
  ([THIRD-PARTY.md](../THIRD-PARTY.md)).
