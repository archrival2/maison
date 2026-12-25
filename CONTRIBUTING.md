# Contributing

Thanks for helping. Maison is TypeScript, and it runs on Node 22.19 or newer. One repository holds the coordinator,
the worker, the CLI and the shared code (`packages/`), the built-in tools and plugins (`plugins/`) and the tests.

## Build and test

```sh
npm ci
npm run build          # TypeScript, build info, the single-file CLI
npm test               # every test in test/state and test/bundles, on this machine
```

The tests start coordinators and workers of their own on 127.0.0.1 in temporary folders. They need no pool, no
network and no GPU: stand-ins answer for GPUs, Blender, FFmpeg and the like. Run one file with
`node --test test/state/<name>.test.mjs` after `npm run build`. A change should come with a test that fails without it.

Changes go into `main` through a pull request; nobody pushes to it directly.

Changes that touch more than one OS should pass on macOS, Windows and Linux. With a pool of your own, Maison can run
its own tests there: `maison run . --worker <a-windows-machine> --type node --action test`.

## The acceptance suite

`node acceptance/run.mjs --local` starts a pool of its own on this machine and checks what each feature promised,
through the CLI, REST and MCP only. Against a real pool: `node acceptance/run.mjs` (see `acceptance/README.md`).

## Checks that run with the tests

`npm test` also runs these checks:

- `node scripts/third-party.mjs --check` fails when a package Maison runs with has a licence outside the
  allowed list, and `THIRD-PARTY.md` must list the runtime packages (`node scripts/third-party.mjs` prints the table).
  A new runtime dependency needs a good reason; tools a plugin drives are installed by users, never bundled.
- `scripts/lint-prose.mjs` checks the README, `docs/` and the CLI's help and messages against
  [docs/writing-style.md](docs/writing-style.md). Read the guide before writing anything a user reads.
- `test/state/render.test.mjs` fails when `schemas/` is out of date. `node scripts/gen-schema.mjs` writes it again.

## How fast the CLI starts

`node scripts/perf-cli.mjs` times the everyday commands from the release build, on one worker of each OS in turn.
It times bare Node, `--version`, help, the overview, and `maison whoami` against a coordinator of its own.
Each command runs 7 times, and the median counts. A command more than 20% slower than that worker's baseline fails.
A run on a busy machine is reported as not comparable instead. Run it after a change to the CLI.

The baselines are kept on the coordinator, in the `perfBaselines` setting, because they name machines.
`node scripts/perf-cli.mjs --baseline` saves the results as the new baselines; the settings history can undo that.
`--workers ID,ID` picks the workers, and `--measure` times this machine only.

To run it nightly, store a key that may submit and read as the secret `MAISON_PERF_KEY`, bound to this
repository. Then add a schedule whose job runs `node scripts/perf-cli.mjs` with that secret. Set `MAISON_URL` in
the command to the coordinator's address.

## A second coordinator for trying changes

`scripts/staging.sh start [REF]` runs a second coordinator and a local worker from a worktree of their own
(`../maison-staging`), with their own data folder (`../maison-staging-data`) and port 7879, and without mDNS, so a
pool's workers never see it. Point the CLI at it with `MAISON_URL=http://127.0.0.1:7879 maison ...`, and stop it with
`scripts/staging.sh stop`.

## Tools and plugins

New programs and kinds of job are definitions, not code: see [docs/plugins.md](docs/plugins.md). Keep them generic,
with probes that are small, real runs.

## Security

Please report vulnerabilities privately, as [SECURITY.md](SECURITY.md) says, not in a public issue.

## Licence

Maison is MIT-licensed ([LICENSE](LICENSE)); by contributing you agree your contribution is too.
