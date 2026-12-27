<img src="../brand/icon.svg" width="64" alt="">

# Maison documentation

This page lists every page of Maison's documentation, grouped by what you want to do. New to Maison? Start with the
[README](../README.md), then [install](install.md).

## Getting started

These pages take you from nothing to a working pool:

- [Install](install.md): Maison on one machine, then on more of them.
- [Networks](networks.md): what to do when your computers don't find each other, or are connected by a VPN.
- [Updating and rolling back](updating.md): a new version on every machine with one button.
- [Install reference](install-reference.md): installs without questions, the tarball, WSL, and notes for each system.

## How-tos

Each one takes you through a single job from start to finish, with pictures:

- [Add a second computer](how-to/add-a-computer.md) to your pool.
- [Render a Blender scene](how-to/render-with-blender.md) on all your computers.
- [Encode a long video](how-to/encode-a-video.md) on all of them, into one file.
- [Test on Windows, macOS and Linux](how-to/test-on-three-systems.md) before you commit.
- [Find the commit that broke a test](how-to/find-the-commit.md) while you do something else.
- [Let your coding agent check its own work](how-to/let-an-agent-check-its-work.md) on real machines.
- [Let an agent look at your app](how-to/look-at-your-app.md) on Windows and macOS.
- [Teach Maison a new job](how-to/make-your-own-plugin.md) with a plugin of your own.

## Guides

Each guide covers one task:

- [Running jobs](jobs.md): build and test on the pool, split a slow test suite, try many values, get files back.
- [The dashboard](dashboard.md): what your machines are doing, and why a job failed.
- [Schedules](schedules.md): jobs that run every night, on each new commit or when another program asks.
- [MCP tools](mcp.md): connect Claude, Codex, GitHub Copilot and other AI apps, and what each tool does.
- [Agent instructions](agent-instructions.md): a note in your project that tells coding agents to use the pool.
- [Job isolation and coding agents](sandbox.md): which jobs run in a sandbox, and coding agents on the pool.
- [Plugins](plugins.md): Blender renders and other work split across machines, and how to write a plugin.
- [Media](media.md): audio and video encoding, images, screenshots compared across machines, LoRA fine-tuning.
- [Graphics cards](gpus.md): send a job to a machine with the right card, and how Maison knows what a card can do.
- [Local models](models.md): language models on your machines, failure summaries and the OpenAI-compatible
  gateway.
- [Godot](godot.md), [Apple](apple.md) and [containers](containers.md): Godot projects, macOS apps from Swift
  packages, and workers and cross-builds in containers.
- [Desktop indicators](indicators.md) and [the per-user helper](helper.md): the pool's state on your desktop, and
  what runs in your own sign-in session.

## Reference

These pages list every command, file and setting:

- [Command reference](cli.md): every `maison` command, generated from the same definitions as `maison help`.
- [Job reference](job-reference.md): what a job can ask of a machine, default commands, how work is split, and limits.
- [File format](file-format.md): tool, plugin and definition files.
- [Adapters](adapters.md): teaching Maison a new build toolchain.
- [Settings, profiles and secrets](settings.md): the settings page and API, what a client may do, and secrets.
- [Keys, sign-in and HTTPS](access.md): scopes, joining machines, the dashboard's sign-in and certificates.
- [How Maison works](architecture.md): what runs where, how code reaches the workers, and how a worker is chosen.

## Operating

These pages are for whoever looks after a pool:

- [Runbook](RUNBOOK.md): restarting, logs, backup and restore, moving a coordinator or a work
  folder.
- [Compatibility](compatibility.md): what an update keeps working, and how long a pool keeps jobs, logs and files.

## Project

These pages are about Maison itself:

- [Contributing](../CONTRIBUTING.md): building, testing and changing Maison.
- [Install from a git checkout](checkout.md): running your pool from the source code.
- [Security](../SECURITY.md) and the [threat model](threat-model.md): how to report a vulnerability, how secrets are
  kept, and what Maison protects against.
- [Releases](releases.md) and [packages](../packaging/README.md): what a release contains and how the packages are
  built.
- [Changelog](../CHANGELOG.md): what changed in each version.
- [Writing style](writing-style.md): how Maison's help and documentation are written.
- [Third-party licences](../THIRD-PARTY.md) and the [licence](../LICENSE).
