# Third-party software

What Maison ships, what it drives, and under which licences. This is the project's own reading of each
project's published licence, not legal advice; each project's own terms decide.

## Verdict

- **Maison ships** its own code and the npm packages it runs with (below): all under permissive licences (MIT, ISC,
  BSD). `node scripts/third-party.mjs --check` fails on any other, and the tests run it. The single-file CLI
  (`packages/cli/dist/maison.mjs`) carries the notices of exactly the packages inlined in it, at its end.
- **The font** of the dashboard and setup is Instrument Sans, under the SIL Open Font License 1.1. Its licence is
  beside it, in `packages/coordinator/static/fonts/instrument-sans-OFL.txt`.
- **Maison ships no third-party program, library binary, model or media.** Every tool below is installed by the user
  (or is already part of the system); the worker finds it, probes it and runs it as a separate program. Running a
  program is not distributing it, and a separate program's licence (GPL included) does not extend to the program
  that starts it. Maison's installers don't download any of them either: NSSM is named for the user to
  install (`winget install NSSM.NSSM`).
- **SQLite** (the coordinator's database) comes from the user's own Node: `node:sqlite`, part of Node (MIT), whose
  SQLite engine is public domain ("in place of a legal notice, here is a blessing": no notice is required). Maison
  ships no SQLite code.
- **Releases** (`scripts/release/build.mjs`) hold Maison's code and these npm packages, bundled; each bundle carries
  the notices of exactly the packages in it, at its end. No prerequisite is in a release: Node, git, the Windows
  service wrapper and every tool below are the user's own installs, which `maison setup` finds or names.
- **Model servers** (Ollama, llama.cpp, vLLM, LM Studio, KoboldCpp, text-generation-webui, Jan, any OpenAI-style
  server) are reached over HTTP only. Maison is their client; it ships and links none of them.
- **Model weights** each have their own licence. Maison ships none and downloads none by itself: `scripts/hf-download.py`
  fetches only what its user names, and the LoRA tool's probe and benchmark use random weights.

Things to keep true:

1. **Scripts that run inside Blender** (`plugins/tools/blender/probe.py`, `bench.py`, `plugins/blender-render/render.py`,
   `plugins/blender-script/run.py`) use Blender's Python API or start a script that does. The Blender Foundation treats such scripts as covered by Blender's GPL when they're
   distributed, so Maison's own licence must stay GPL-3.0-compatible (MIT, BSD-2/3-Clause and Apache-2.0 are), or those
   files must say GPL-3.0-or-later.
2. **Never bundle an FFmpeg build** (or x264, x265, HandBrake, MKVToolNix, SoX) in a release: those builds are GPL, and
   "nonfree" FFmpeg builds can't be redistributed at all. Users install their own; that's what the probes are for.
3. **Codec patents** (H.264, HEVC): hardware encoders come with the GPU and its driver; software encoders are the
   user's own install. Maison ships no encoder.
4. **A new runtime npm dependency** must be on the allowed list (`ALLOWED` in `scripts/third-party.mjs`); dev-only
   packages (TypeScript, esbuild, test helpers) aren't shipped and aren't checked.

**Maison's own licence is MIT** (`LICENSE`, and `"license": "MIT"` in each package), chosen by the owner. MIT is
GPL-3.0-compatible, so item 1 holds.

## Tools the plugins drive (installed by the user)

| Tool | Used for | Licence (as published) | How Maison uses it |
|---|---|---|---|
| FFmpeg, FFprobe | encode, probes, benchmarks | LGPL-2.1-or-later; GPL-2.0-or-later when built with GPL parts (x264, x265); "nonfree" builds not redistributable | runs the user's build |
| Blender | renders, probes, benchmarks | GPL-3.0-or-later | runs it with Maison's scripts (item 1) |
| PyTorch, transformers, peft (the LoRA tool) | LoRA training, compute benchmark | BSD-3-Clause; Apache-2.0; Apache-2.0 | runs the user's Python with Maison's script |
| x264, x265 | encodes, version facts | GPL-2.0-or-later | runs the user's build |
| SVT-AV1, aomenc, rav1e | AV1 encodes | BSD-3-Clause-Clear, BSD-2-Clause (with the AOM patent licence), BSD-2-Clause | runs the user's build |
| LAME, FLAC, opusenc, oggenc, SoX | audio | LGPL-2.0-or-later; GPL-2.0-or-later (tools); BSD-2-Clause; GPL-2.0; GPL-2.0-or-later | runs the user's build |
| HandBrake, MKVToolNix, MP4Box (GPAC) | video, containers | GPL-2.0; GPL-2.0; LGPL-2.1-or-later | runs the user's build |
| Godot | game exports | MIT | runs the user's install |
| .NET SDK, Stryker.NET | builds, Native AOT, mutation tests | MIT; Apache-2.0 | runs the user's install |
| Chrome, Chromium, Edge | web screenshots | proprietary; BSD-3-Clause; proprietary | runs the user's browser headless |
| Podman | container images | Apache-2.0 | runs the user's install |
| Apple Command Line Tools | macOS app builds | Apple's licence | runs the user's install |
| ComfyUI | image generation | GPL-3.0 | an HTTP server the user runs |
| Git, Node, Python, CMake, Go, Java, Rust, Swift | builds and tests (adapters) | GPL-2.0; MIT; PSF-2.0; BSD-3-Clause; BSD-3-Clause; GPL-2.0 with the Classpath exception (OpenJDK); MIT or Apache-2.0; Apache-2.0 | runs the user's toolchains |
| NSSM | Windows services | public domain | the user installs it; the scripts call it |

## npm packages Maison runs with

Generated by `node scripts/third-party.mjs` from `package-lock.json` (runtime packages only; a test checks this list
against the lock file). Each package's licence text is in its folder under `node_modules`, and in the single-file
CLI's notices.

| Package | Licence |
|---|---|
| @hono/node-server | MIT |
| @leichtgewicht/ip-codec | MIT |
| @modelcontextprotocol/sdk | MIT |
| accepts | MIT |
| ajv | MIT |
| ajv-formats | MIT |
| body-parser | MIT |
| bonjour-service | MIT |
| bytes | MIT |
| call-bind-apply-helpers | MIT |
| call-bound | MIT |
| content-disposition | MIT |
| content-type | MIT |
| cookie | MIT |
| cookie-signature | MIT |
| cors | MIT |
| cross-spawn | MIT |
| debug | MIT |
| depd | MIT |
| dns-packet | MIT |
| dunder-proto | MIT |
| ee-first | MIT |
| encodeurl | MIT |
| es-define-property | MIT |
| es-errors | MIT |
| es-object-atoms | MIT |
| escape-html | MIT |
| etag | MIT |
| eventsource | MIT |
| eventsource-parser | MIT |
| express | MIT |
| express-rate-limit | MIT |
| fast-deep-equal | MIT |
| fast-uri | BSD-3-Clause |
| finalhandler | MIT |
| forwarded | MIT |
| fresh | MIT |
| function-bind | MIT |
| get-intrinsic | MIT |
| get-proto | MIT |
| gopd | MIT |
| has-symbols | MIT |
| hasown | MIT |
| hono | MIT |
| http-errors | MIT |
| iconv-lite | MIT |
| inherits | ISC |
| ip-address | MIT |
| ipaddr.js | MIT |
| is-promise | MIT |
| isexe | ISC |
| jose | MIT |
| json-schema-traverse | MIT |
| json-schema-typed | BSD-2-Clause |
| math-intrinsics | MIT |
| media-typer | MIT |
| merge-descriptors | MIT |
| mime-db | MIT |
| mime-types | MIT |
| ms | MIT |
| multicast-dns | MIT |
| negotiator | MIT |
| object-assign | MIT |
| object-inspect | MIT |
| on-finished | MIT |
| once | ISC |
| parseurl | MIT |
| path-key | MIT |
| path-to-regexp | MIT |
| pkce-challenge | MIT |
| proxy-addr | MIT |
| qs | BSD-3-Clause |
| range-parser | MIT |
| raw-body | MIT |
| require-from-string | MIT |
| router | MIT |
| safer-buffer | MIT |
| send | MIT |
| serve-static | MIT |
| setprototypeof | ISC |
| shebang-command | MIT |
| shebang-regex | MIT |
| side-channel | MIT |
| side-channel-list | MIT |
| side-channel-map | MIT |
| side-channel-weakmap | MIT |
| statuses | MIT |
| thunky | MIT |
| toidentifier | MIT |
| type-is | MIT |
| unpipe | MIT |
| vary | MIT |
| which | ISC |
| wrappy | ISC |
| ws | MIT |
| zod | MIT |
| zod-to-json-schema | ISC |
