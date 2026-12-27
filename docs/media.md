# Encoding, images, screenshots and fine-tuning

This page is for anyone who encodes audio or video, generates images, compares screenshots or fine-tunes a small
model on the pool. After reading it you can run each of these jobs, know which machines take them, and read what
comes back.

To encode your first video, start with [Encode a long video](how-to/encode-a-video.md). This page has the details.

Each of these jobs is a [plugin](plugins.md), with a `maison` command and an MCP tool of its own. It runs on machines
where the program it needs passed a real test.

## Audio and video encoding

These commands encode on the pool:

```bash
# one FFmpeg command, on the best machine for it
maison ffmpeg -i clips/a.mov -c:v libx265 -crf 24 out/a.mp4
# lands on a Mac, where VideoToolbox passed its test
maison ffmpeg -i in.mov -c:v prores_videotoolbox prores.mov
# a long video: segments across the pool, joined and checked
maison encode film.mov --codec hevc_nvenc --quality 24
# a folder of audio files, spread across the pool
maison transcode-audio --files album/ --formats flac,mp3,opus
# refused: "... has no libfdk_aac (not built in) ..."
maison ffmpeg -i in.wav -c:a libfdk_aac out.m4a
# a file already on that worker: nothing is uploaded
maison ffmpeg --worker pc-2 -i worker:D:/Videos/film.mkv -c:v libx265 film.mp4
```

Progress for each of them comes from FFmpeg's `-progress` output, in seconds encoded. It shows in `maison job`, in
MCP and on the dashboard, whose page for a split job also shows the measure, join and check stages.

### Encoders are facts

`plugins/tools/ffmpeg` finds every FFmpeg and FFprobe on a machine. On Windows it looks by full path, so a service
sees a per-user winget install. Each encoder that FFmpeg lists (`-encoders`) counts only after a 1-second test encode
with it passed, as the account jobs run under. That covers libx264, libx265, SVT-AV1, rav1e, libaom, VP9, ProRes,
NVENC, VideoToolbox, Quick Sync, AMF and the audio encoders. Hardware encoders are GPU capabilities
([gpus.md](gpus.md)).

Standalone encoders and helpers are reported with their versions after their own 1-second test
(`plugins/tools/encoders`). They are lame, flac, opusenc, oggenc, x264, x265, SvtAv1EncApp, rav1e, aomenc, sox,
mkvmerge, MP4Box and HandBrakeCLI.

Needs ask for an encoder, not a program. `--needs x265>=3.5` is met by a standalone x265, or by an FFmpeg built
with libx265 of that version.

A build added by path in worker.json is reported beside the stock one, with its own fingerprint: its version plus a
hash of its configuration. `--needs ffmpeg@tuned` runs only on this one:

```jsonc
"tools": { "ffmpeg": [{ "path": "/opt/ffmpeg-tuned/bin/ffmpeg", "name": "tuned" }] }
```

### One FFmpeg command

`maison ffmpeg`, or the MCP tool `ffmpeg`, takes the arguments as you would type them. Local files among them are
sent once, by content hash. The last argument names the output, which is downloaded where it points. A file that is
already there is replaced only with `--force`. The command
runs where every encoder named after `-c:v` or `-c:a` passed its test, or is refused, naming the encoder no
machine has.

### One long video, split by time

`maison encode`, the MCP tool `encode` and the plugin `ffmpeg-encode`, splits one video by time:

1. FFprobe measures it first: its length, frame count and keyframes, and what it carries. That is its audio and
   subtitle tracks, attachments, chapters, HDR10 metadata and Dolby Vision.
2. The segments start on keyframes and are encoded across every machine with the encoder, all with one encoder
   version. Where FFmpeg says it, that is the encoder's own version: x264's core, x265's version. Two FFmpeg builds
   with the same x264 core make pictures of the same quality, though not the same bits, so they share a job; the
   seam check scores them. Otherwise, and for an install that worker.json gives its own name, the version is the
   FFmpeg build. A GPU encoder never mixes GPU models, such as an RTX 3090's NVENC and a 4090's. The result names
   the machines left out, with their encoder.
3. The concat demuxer joins the segments without re-encoding, with everything else the source has: every audio and
   subtitle track, attachments such as fonts, chapters, titles and languages. An MP4's text subtitles become SRT
   for Matroska, and the result says so.
4. The joined result is decoded whole. It must have the input's length and frame count, with no decoder errors,
   and carry everything the input did. What a re-encode can't carry, such as Dolby Vision's dynamic metadata and
   HDR10+, is named in the result. Anything else missing fails the check. H.264 and HEVC segments are MPEG-TS, so
   segments from different GPUs of one model join cleanly.
5. Every seam, at most 40 spread over the result, is scored against the source with PSNR, frame by frame over
   2 s: the 4 frames at the seam against the frames around them. A seam more than 1 dB worse, or one that slips a
   frame, fails the check and is named. The result gives the worst seam either way. The check reads only those
   seconds of the source, streamed when the source is big.

`--seams compare` is slower and opt-in. It also encodes 4 s around each seam whole, with the pieces' encoder, and
puts split and whole side by side for every seam. A seam more than 1 dB below the whole encode fails. The check
then waits for a machine with that encoder.

Segments are sized for the pool by default. These options change the cuts:

- `--segment 10` asks for 10-second pieces. A last piece under half that joins the one before.
- `--cuts scene` measures scene changes first, with a decode of the whole video. It then cuts at the scene change
  nearest each segment's end, so no cut falls inside a shot.

`maison artifacts <group>` brings back the joined file only.

### Audio files

`maison transcode-audio`, or the MCP tool `transcode_audio`, takes one file per run. Each machine fetches only its
own files, and decodes each file once into every format asked for. An output keeps its input's name, so two files
of the same name, from two folders or with two extensions, are refused before anything runs.

### Files already on a worker

`worker:PATH` names a file on the machine the job runs on. The job reads it there in place, read-only, and only the
result comes back. MCP takes the same `worker:PATH` in the arguments, with `worker`.

The file must be inside a folder that the worker's owner lists in worker.json, such as
`"sharedFolders": ["D:/Videos"]`. Anything else is refused at submit, and the refusal names the folders. The job
runs only on that worker. Without `--worker`, it runs on the one machine that shares that folder. In a sandboxed
job the folder is readable and nothing in it is writable, and a link inside it that leads out of it is refused.

### Big files

A plugin input marked `stream` isn't copied to the worker at all. FFmpeg's inputs are marked so: the video of
`maison encode`, and the input files of `maison ffmpeg`. FFmpeg reads the file by URL through the worker's own local
proxy, and a piece of a split reads only its slice. On the coordinator's own machine, it reads straight from the
coordinator's store. The join and measuring steps go where the file already is.

A split job's summary says what moved: "input: 20.1 GB; fetched over the network 20.4 GB (1.01x), read on the
coordinator's machine 20.1 GB". A worker fetch that breaks goes on from the byte it stopped at.

[plugins.md](plugins.md#inputs-and-disk-space) covers how inputs are sent, big files and free disk space for every
plugin.

### Hardware encoder sessions

A hardware-encoder job counts against the worker's `maxGpuJobs`. It goes only where the GPU's open encoder sessions,
by any program, leave room under `maxEncoderSessions` in worker.json. The default is 8, GeForce's limit for NVENC.

## Images

A worker that runs ComfyUI reports it like any other tool: its version, the GPU it runs on, and whether it has a
checkpoint. The worker looks at `127.0.0.1:8188`, or at a URL in worker.json's `tools.comfyui`. A machine without
ComfyUI is normal and never an error. The worker checks again every 30 s, so starting or stopping ComfyUI shows up
without restarting anything.

ComfyUI's API has no auth, so keep it on 127.0.0.1. Jobs reach it through the worker on the same machine.

```
maison generate-image "a lighthouse at dusk" --count 8 --size 1024x1024 --out imgs
```

The images land in `imgs/001-seed1234.png` and so on.

`maison generate-image`, the MCP tool `generate_image` and the plugin `image-generate` make SDXL text-to-image
pictures. The job sends one request per image, one at a time, each with the next seed. Files are named
`001-seed<seed>.png`, and the job's result lists the seeds, so `--seed` makes any image again. Other workflows are
plugins too ([file-format.md](file-format.md#services-tools-found-over-http)).

`POST /v1/images/generations` answers OpenAI clients, such as `client.images.generate(prompt=..., n=..., size=...)`,
with `b64_json` or `url`, plus each image's `seed`. Maison adds the fields `negative_prompt`, `seed` and `steps`. The
request needs the `submit` scope as well as `models` ([models.md](models.md)).

GPU memory decides placement. The plugin asks for about 9 GB (`resources.gpuMemMB`). A GPU whose memory other
programs hold, such as a loaded LLM, is passed over, and the job waits until there is room.

With nothing to generate with, the tools say "no image generator available" and why, for each machine. A machine's
per-user helper can start ComfyUI when it allows a service named `comfyui` in helper.json
(`features.services.allow.comfyui`, with its command and `"url": "http://127.0.0.1:8188", "healthPath":
"/system_stats"`). Maison then asks the helper to start ComfyUI and says to try again in about a minute
([helper.md](helper.md)).

The dashboard's job page shows the images, each with its seed.

## Screenshots compared across machines

`maison screenshot` has each machine's own headless browser (Chrome, Chromium or Edge) draw the same web page. It
then compares every machine's screenshot with one machine's, pixel by pixel, within tolerances:

```
maison screenshot site/index.html --width 1280 --height 800 --out shots   # every capable machine
maison screenshot --url https://example.com/ --machines mac-mini,pc-1 --baseline mac-mini
```

### The browser

`plugins/tools/browser` reports the browser with its brand and full version, read from a page it loads. A browser
counts only after a test screenshot, taken as the account jobs run under. Edge, for one, won't start headless as
Windows' SYSTEM account, and such a machine never gets the job. The browser runs with a profile folder of its own
each time, a mock keychain and a basic password store, so it never touches the signed-in user's browser data.

Each machine uses its own browser. When their versions differ, the verdict says which ran where.
`--needs browser=159.0.8154.108` keeps the job to machines with that version.

### Which machines take it

Each machine gets one piece, pinned there. By default that is every online machine that can, except those that take
only pinned jobs (`placement: "on-request"`). `--machines` names machines instead, and a named machine that can't is
refused at once, with the reason.

`maison` asks the coordinator first, with a dry run (`dryRun` on `POST /api/jobs`), and sends the files only when
some machine can run the job. This holds for every plugin.

### The comparison

The comparison runs on any machine: Maison's own `imgdiff` ships with the worker. A pixel differs when a colour
differs by more than `--tolerance`, from 0 to 255, 16 by default. The job fails when more than `--max-diff` percent
of a screenshot's pixels differ, 0.5 by default, or when its size differs. Fonts and anti-aliasing differ between
operating systems. So pages with text usually need a higher tolerance or limit across OSes than across machines of
one OS.

`--settle MS` gives the page's scripts and timers time before the screenshot, 1000 ms by default. The page's folder
is sent with it, so its styles and pictures load.

The result, passed or failed, has these files:

- `<machine>/<name>.png` for every machine;
- `diff/<machine>/<name>.png`, with the differing pixels red;
- `compare.json`.

The verdict's note names what differs. `maison screenshot test/fixtures/web-sample/index.html` is a sample: layout,
colours, an SVG and a drawing made by a script. It has no text, so it matches across operating systems pixel for
pixel.

### Desktop programs

`maison screenshot-app` does the same for desktop programs, through each machine's per-user helper
(`maison helper`). The helper starts the program as the user signed in there and takes a picture of its first
window:

```
# out/ holds win-x64/, osx-arm64/ and linux-x64/
maison screenshot-app SampleApp --inputs out --settle 2000
# a program inside the helper's folders
maison screenshot-app /opt/tools/viewer --machines linux-laptop
```

A machine gets a piece when its helper is connected, has `features.screenshots` on in its `helper.json`, and found
that pictures can be taken there. Other machines never get a piece. A named one says why: no helper, what stops it
from taking pictures, or a helper that runs only programs inside its folders. Machines with the same reason are named
together. [helper.md](helper.md) covers the helper.

A worker reports the fact `desktop`: `no: a container`, `no: WSL ...`, `no: no X11 or Wayland session running`, or
else `yes`. `MAISON_DESKTOP` sets it outright. A machine without a desktop is reported as "no desktop", and isn't
asked for a helper.

The program is sent with `--inputs`, and the helper must allow programs sent with a job. When the builds differ per
platform, put one build per platform in folders named like .NET's runtime ids. Or name a full path on the
machines. `test/fixtures/avalonia-sample` is a sample: borderless, with no text. Its README has the commands to
build it on the pool.

The comparison and its result are those of `maison screenshot`. To keep a program open and take pictures of it one after
another, use [`maison app`](how-to/look-at-your-app.md).

## LoRA fine-tuning

`maison lora` trains a LoRA adapter for a small language model on one machine that has PyTorch, transformers and
peft:

```
maison lora test/fixtures/lora-sample/qa.jsonl     # the tiny model: tries the plugin out
maison lora examples.jsonl --model /models/my-small-model --steps 300 --lr 2e-4
```

The tool, `plugins/tools/lora`, is a Python with those libraries, running Maison's own `lora.py`. It counts only
after a real training run. A tiny model made on the spot with random weights learns a few lines: its loss must drop
and its adapter must load back. Nothing is downloaded. The worker finds a virtual environment at
`%ProgramData%\Maison\lora` on Windows or `~/.maison/lora` elsewhere on its own. Name another in worker.json, as
`tools.lora`.

The job takes these inputs:

- The data is JSON lines, each `{"text": ...}` or `{"prompt": ..., "completion": ...}`. A line that is neither fails
  the job, naming the line.
- The model is a folder on the machine in Hugging Face format, read with `local_files_only`, so it is never fetched.
  Or it is `tiny`.
- `--device auto` trains a real model on the GPU, CUDA first, then Apple's, and `tiny` on the CPU.

The result is `adapter/`, with `adapter_model.safetensors` and `adapter_config.json`, and `train.json`, with the loss
at each step. The verdict line gives the loss at the start and the end. The job fails when the loss did not drop.

Getting a model onto a machine is up to you. `scripts/hf-download.py REPO_ID FOLDER` fetches only what a model needs
to load, with that machine's Python and `huggingface_hub`. It prints each file's size and the weights' SHA-256, so a
pool job that runs it reads plainly in the log.
