# Schedules

This page is for a pool owner who wants jobs to run by themselves: every night, on each new commit, or when another
program asks. After reading it, you can add a schedule and see why a run waited or was skipped.

## Before you start

Work on the machine that runs the pool. The `maison` command there is the owner's, and may add schedules. On another
computer you need a key with the `settings` scope, and `maison whoami` says what yours may do.

The project has to be in the pool. It is once you have run `maison run` in it. Its name is the folder's name.

## Run something every night

This runs the tests of `my-app` at 02:00, once on each system:

```bash
maison schedule add nightly --cron @nightly --repo my-app --command "npm ci && npm test" --all-os
```

It uses the code you last sent to the pool. If every system must also write the same files, add `--same GLOB`, as in
[the guide to jobs](jobs.md#check-that-every-system-writes-the-same-files). The time is that of the machine that runs
the pool. Besides `@nightly` there are `@hourly`, `@daily`, `@weekly` and `@monthly`, and you can write any other time
in cron's five fields:

```bash
maison schedule add weekday-build --cron "30 7 * * 1-5" --repo my-app --command "npm run build"
```

## Run on each new commit

The pool can follow a branch by itself. This looks for a new commit every 10 minutes:

```bash
maison schedule add my-app-main --poll 10 --url https://github.com/you/my-app.git \
  --branch main --command "npm ci && npm test"
```

For a private repository, [store a token as a secret](settings.md#secrets) and name it with `--token-secret`. The
repository has to be one you [trust](sandbox.md#trusting-a-repository). Only the owner can add a schedule that fetches
code or uses a secret.

## Run when another program asks

A schedule with `--webhook` has no time of its own:

```bash
maison schedule add package --webhook --repo my-app --command "npm run package"
```

It runs when a program calls `POST /api/schedules/package/hook` with a key that has the `submit` scope.

## Check that it works

Start it once yourself, and look at the result:

```bash
maison schedule run nightly   # run it now
maison schedule runs nightly  # every run and how it went
maison schedule list          # all schedules, and when each one runs next
maison schedule rm nightly    # remove it, with its history
```

The dashboard shows the schedules too, with a "Run now" button. `maison schedule digest` sums up the last day in a few
lines, and `--hours 72` looks back three days. To have that in the log each morning, set `scheduling.digestAt` to a time
such as `"07:30"` in `coordinator.json`.

## Keep it out of your way

A schedule doesn't start a job on a machine that is busy with other programs, such as a game. It waits. You can be
stricter:

- `--idle 30` waits until nobody has used the machine's keyboard or mouse for 30 minutes.
- `--quiet 08:00-18:00` starts nothing in those hours. A range may go past midnight.
- `--defer-max 120` gives up after waiting two hours. Without it, a run gives up after six.

A machine that can't tell whether someone uses it counts as free. WSL and containers are like that. For quiet hours that
apply to every schedule, set `scheduling.quietHours` in `coordinator.json`.

You can also keep renders and encodes off a machine while you use it, whoever started them. Open Maison there, choose
"Change" beside "Jobs on this computer", and turn on "Wait while I'm using this computer".

## If something goes wrong

`maison schedule runs NAME` says what happened to each run:

- "Deferred" means that the run waits. The reason is beside it, such as
  `pc-1 GPU 85% busy with other programs: game.exe`.
- "Skipped" means that it waited too long, with the last reason.
- "Error" means that it couldn't start. When a branch can't be fetched, the pool tries three times, a minute apart.
- The run used older code than you expected. The code sent last came from a key that may not run this job itself, for
  example one that was revoked. The line names what was skipped.
- The pool was off at the time. It runs the job once when it's back, however many times it missed.

## Write a schedule as a file

`maison schedule add nightly --file nightly.jsonc` reads everything from a file, which can do more than the options. It
has these parts:

- `when`: `cron`, `pollMin` or `webhook`;
- `source`: `repo`, or `url` with `branch` and `secret`;
- `job`: the job as `POST /api/jobs` takes it, without the code to run it on;
- `rules`: `quietHours`, `onlyWhenIdle` and `deferMaxMin`.

For example, `"job": {"type": "node", "action": "test", "shards": {"tests": 4}}` splits the tests over four machines. A
schedule can run builds, tests and plugins, but not coding agents.

[Security](../SECURITY.md#schedules) says what a schedule may reach. A token never leaves the machine that runs the
pool.
