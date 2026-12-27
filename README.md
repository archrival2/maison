<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/maison-white.svg">
    <img src="brand/maison.svg" width="320" alt="Maison">
  </picture>
</h1>

Maison puts all your computers to work on whatever you're doing on one of them. Your Windows PCs, Macs and Linux
machines become one pool. Give the pool a Blender render, a long video, a build or a test suite. It picks the machines
that can do the job, shares the work between them and brings the results back to you.

![Six frames of an animated desk planetarium, each marked with the computer that rendered it: office-pc, mac-mini or
studio-pc](docs/images/render-frames.jpg)

The film in this picture has 240 frames. Two Windows PCs and a Mac rendered it together, from one command:

```bash
maison render planets.blend --frames 1-240
```

Maison runs on your own machines, on your own network. There's no account to make and no cloud service behind it.

## Share the work of every computer you own

A render, a video encode or a slow test suite is cut into pieces, and every free machine takes the next piece when it's
ready for one. A faster machine ends up doing more of them. If a machine drops out, another one does its piece. When the
last piece is done, the frames are in one folder, or the video is one file again, joined and checked.

![The page of a render in progress. Each block of frames shows the machine that has it, and whether it's done, running
or waiting](docs/images/render.png)

Your scene and its textures are sent along, and Maison only picks machines where Blender passed a test render first.
You can keep using a computer that's in the pool. When you start a game or another heavy program on it, it takes no new
pieces until you're finished.

Step by step: [render a Blender scene](docs/how-to/render-with-blender.md) or
[encode a long video](docs/how-to/encode-a-video.md).

## Test on Windows, macOS and Linux before you commit

Run your tests on a real machine of each system, with the code exactly as it is in your folder now:

<!-- prose-ok-start: a real run's output, which can't be wrapped -->
```console
$ maison run --all-os
failed: photo-site node/test fails on windows; passes on linux, macos
  linux    passed on linux-box in 0.2 s (3 tests passed)  j-17f9af7ca4
  macos    passed on mac-mini, case-sensitive file system, in 0.1 s (3 tests passed)  j-5febf9b8b8
  windows  failed on office-pc in 0.4 s (1 of 3 tests failed)  j-5f256c6990
fails on windows only:
  - a photo's page is under its album (test/links.test.js:5): AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | + actual - expected | + '\\albums\\beach\\sunset' | - '/albums/beach/sunset'
group g-daaa0d4d46; one OS's full log: maison logs <job id>
```
<!-- prose-ok-end -->

You see which system fails, which test, and the line. Here a link was built with Windows' backslashes, a mistake that
never shows on a Mac. Fix it and run the same command again: there's no commit to make and no CI run to wait for.

Maison recognises .NET, Node, Go, Rust, Python, Java, CMake, Swift and Godot projects and runs their usual test command.
For anything else, give it yours: `maison run --command "make check"`.
[Test on three systems](docs/how-to/test-on-three-systems.md) goes from the first run to a nightly one.
[Find the commit that broke a test](docs/how-to/find-the-commit.md) is for the day one of them fails.

## Let your coding agent check its own work

Connect Claude, Codex, GitHub Copilot or another AI app, and it can use the pool too. An agent working on your laptop
runs the tests on a Windows PC, a Mac and a Linux machine. It reads what failed and fixes it before it tells you it's
done. The builds run on the pool, so your laptop stays free for you.

Open Maison and choose "Connect" beside "AI apps", or run `maison setup claude`.
[Let your agent check its work](docs/how-to/let-an-agent-check-its-work.md) shows the rest, and
[MCP tools](docs/mcp.md) lists what an agent can do.

## Have a build server of your own

The machines you already have can build every commit, or run the whole test suite each night:

```bash
maison schedule add nightly --cron @nightly --repo photo-site \
  --command "npm ci && npm test" --all-os
```

A job can go to any machine that has what it needs, such as Docker or Xcode, and the files it makes are kept for you to
download. Results are on the dashboard, with every machine and what it's doing.

![The dashboard with two jobs running: a render on three machines and a video encode on a fourth. Below them, a timeline
of what each machine did in the last 15 minutes](docs/images/dashboard.png)

## Add what's missing yourself

A script that works on one file can work on hundreds, on all your machines at once. This makes a plugin from a working
example, and you put your own Python, JavaScript or shell script in it:

```bash
maison plugin new contact-sheet
```

Your plugin becomes a command of its own, `maison contact-sheet`. There's no new version of Maison to wait for, and the
other machines need only the language your script is written in. The pool's owner approves a plugin on the dashboard
before it runs for the first time. [Teach Maison a new job](docs/how-to/make-your-own-plugin.md) makes one from start to
finish.

## Install

Four steps take you from nothing to a first job:

1. Download Maison from the [latest release](https://github.com/archrival2/maison/releases/latest) and open it: the MSI
   on Windows, or the dmg on macOS. On Linux, install the deb or the rpm and run `maison setup`.
2. Setup opens in your browser. Choose "Start a pool here" and pick a disk for Maison's files.
3. Choose "Open the dashboard". You are the pool's owner, signed in.
4. Run `maison run` in a repository to try it.

To add another machine, install Maison there and choose "Join this pool". It shows a code of four characters. Your
dashboard asks about the machine: approve it there if the code is the same.
[Add a second computer](docs/how-to/add-a-computer.md) shows each step.

Every machine needs Node 22.19 or newer (on Node 24, 24.5 or newer) and git. The Windows installer gets what is missing;
the others say how. [docs/install.md](docs/install.md) has the steps for each system, and
[docs/install-reference.md](docs/install-reference.md) the rest, such as installs without questions. To use the CLI on a
machine that isn't part of the pool, run `maison login` and approve the code it shows.

## What else it can do

Each of these has its own page:

- Encode audio and video, make images, compare screenshots across machines and fine-tune a LoRA:
  [media](docs/media.md).
- Use every machine's GPUs, whatever the vendor: [GPUs](docs/gpus.md).
- Ask the language models on your machines, through one OpenAI-compatible address: [local models](docs/models.md).
- Give coding agents work in a sandbox, or let several compete on a fix: [coding agents](docs/sandbox.md).
- Run one command over hundreds of values, and collect the files: [running jobs](docs/jobs.md).
- Build Godot games, macOS apps and container images: [Godot](docs/godot.md), [Apple](docs/apple.md) and
  [containers](docs/containers.md).
- Start jobs on a schedule, on a new commit or from a webhook: [schedules](docs/schedules.md).

## Security

Jobs run commands on your machines, so Maison is meant for machines and people you trust, on your own network. Every
request for data or work needs a key, and each key has only the scopes it needs: reading, submitting jobs, settings,
models or the owner's. Each machine gets its own key when it joins. Traffic uses HTTPS with a certificate the pool
makes itself, which each machine pins when it joins. Coding agents that Maison runs work in a sandbox on macOS and
Linux. Jobs of repositories you haven't trusted run there too when you turn that on; it's off by default. Windows has
no sandbox. [docs/access.md](docs/access.md) covers keys, sign-in and HTTPS. [SECURITY.md](SECURITY.md) covers secrets
and how to report a vulnerability. [docs/threat-model.md](docs/threat-model.md) says what Maison protects against and
what it doesn't.

## More

The rest of the documentation:

- [docs/README.md](docs/README.md): every page, by what you want to do.
- [docs/cli.md](docs/cli.md): every command. `maison help --all` lists them, `maison COMMAND --help` shows one.
- [CONTRIBUTING.md](CONTRIBUTING.md): building, testing and changing Maison.
- [CHANGELOG.md](CHANGELOG.md): what changed in each version.

Maison is under the MIT licence: see [LICENSE](LICENSE). [THIRD-PARTY.md](THIRD-PARTY.md) lists the licences of
what it ships, and what you install yourself.
