# Desktop indicators

This page is for anyone who wants the pool's state on their desktop without opening the dashboard, and for anyone
changing one of the indicators. After reading it you can set an indicator up, read what it shows, and know what it
sends to the coordinator.

The indicator is a status icon for the pool on GNOME, macOS and Windows. It shows whether the pool is idle, running
or failed, the workers and their state, the jobs that run or wait, and the local models that are loaded. A job
submitted from this machine notifies you when it ends. From the menu you can cancel a job, copy its `maison logs`
command, open the dashboard already signed in, and set this machine's worker to normal, to run only when asked or
paused. You can also choose which jobs [notify you](#notifications).

It is a light client: nothing runs in it but drawing a menu, and it holds one WebSocket. Three native front ends
share this behaviour:

| OS | Front end | Folder | Build |
|---|---|---|---|
| Linux (GNOME 45+) | GNOME Shell extension (GJS, ES modules) | `indicators/gnome` | none (plain JS) |
| macOS 14+ | menu-bar app (SwiftUI `MenuBarExtra`) | `indicators/macos` | `swift build` as a Maison job on a Mac |
| Windows 10/11 | tray app (.NET 10, `NotifyIcon`) | `indicators/windows` | `dotnet publish` as a Maison job on Windows |

## Set it up

Every installer brings the indicator, turned off. The last page of `maison setup` has a "Turn on" button for it. You
can also turn it on or off from the terminal, as the user who wants it and without administrator rights:

```bash
maison indicator on
maison indicator off
maison indicator show    # where it connects to
```

It then starts each time you sign in. What that takes depends on the OS:

- GNOME finds a new extension only when a session starts, so sign out and in once. The tarball brings the extension
  too, and `maison indicator on` copies it to your own extensions.
- On macOS, the app is in `/Library/Maison`, and a launch agent of yours starts it. The first time, macOS asks whether
  it may send notifications.
- On Windows, the app needs the .NET 10 Desktop Runtime. When that's missing, setup offers to install it with winget.
  Windows may keep the icon behind the arrow beside the clock; drag it out to see it all the time.

An update, from the dashboard or with an installer, brings a new indicator with the rest of Maison, and the one that is
on becomes that one. The app on macOS and Windows closes and starts again as the new one. It looks for it when the pool
sends its state, which happens as this machine's worker comes back after the update. GNOME needs a sign-out for it.
Going back to the version before takes the indicator back too. Removing Maison removes it. A tarball has the macOS and
Windows apps when it was [built with them](releases.md#building). An indicator never runs work.

## Connection

The indicator reads where to connect from `connection.json` in its own folder:

- macOS: `~/Library/Application Support/maison-indicator`
- Windows: `%LOCALAPPDATA%\maison-indicator`
- Linux: `$XDG_CONFIG_HOME/maison-indicator`

`maison indicator on` writes it with the CLI's own address (configured or found by mDNS), key and pinned
certificate, readable by this user only. It has these fields:

- `url`: the coordinator's address. `MAISON_URL` overrides it.
- `key`: absent when the coordinator runs without keys.
- `coordinatorPin` or `coordinatorCa`: the coordinator's certificate, for HTTPS.
- `host`: this machine's name as the CLI sends it.
- `machine`: this machine's worker.

The file is read again on each reconnect, so a new `setup` takes effect without restarting.

The indicator opens one WebSocket, `GET /events?host=<host>`, with `Authorization: Bearer <key>` when there is a key.
The key needs the `read` scope, and `submit` to cancel a job or change the mode. Nothing is polled.

## Messages from the coordinator

The coordinator sends JSON, one message per frame. There are four kinds:

- `hello`: `{protocol, coordinator: {version, commit}, you: {host, addr, name, scopes}}`.
- `state`: `{at, pool, workers, jobs, models}`. It comes at once and then whenever something changed, at most one
  every 0.5 s. Its parts are these:
  - `pool`: `{workersOnline, workers, slots: {used, max}, running, queued, lastFailed}`.
  - `workers[]`: `{id, online, healthy, os, slots: {used, max}, mode: normal|on-request|paused, modeLocked?,
    busy?, problem?, hw?}`. `modeLocked` is true when the machine's icon isn't allowed to change the mode. `hw` is the
    machine's hardware in short: `Intel Core i9-10900K · NVMe 1586 MB/s · Hyper-V`.
  - `jobs[]`: running and queued jobs first, then up to 15 finished in the last day. Each is `{id, title, status,
    worker, groupId?, piece?, createdAt, startedAt?, finishedAt?, durationSec?, stage?, timings?: {queue, prep,
    build, test}, progress?: {done, total}, tests?: {total, failed}, note?, origin?}`, with timings in seconds.
  - `models`: one line, the loaded local models ("qwen3-coder on pc-2") or "no local model loaded".
- `finished`: `{job, headline, path, mine, group?}` when a job ends. For a group (an all-OS run, a split job, a
  pipeline) it comes once, when its last job ends. Its headline is then the group's verdict ("maison node/test fails
  on windows; passes on linux, macos") and `path` is the group's page. `mine` is true for work submitted from this
  machine, by the CLI, by `maison mcp` or by an agent using either.
- `tick`: every 15 s, with nothing else, along with a WebSocket ping.

The coordinator pings and ticks every 15 s. With no frame and no ping for 35 s, or when the socket closes, the
indicator shows **Can't reach the pool** at once. It never shows stale data: the menu says so and greys
the rest. It reconnects after 1, 2 and 5 s, then every 10 s, quietly, with no notification for it.

## What it shows

The icon shows one state, the first of these that holds:

1. unreachable: Maison's icon, faded;
2. running, when a job is running: the icon with a dot;
3. failed, when the latest job that finished in the last hour failed: the icon with a cross, or a red dot on Windows;
4. idle: the icon alone.

The menu has these parts, from the top:

1. A summary line: `4 of 5 machines online · 3 of 12 slots · 2 running, 1 waiting`.
2. The machines: `pc-1   2/4   when asked`, or `paused`, `offline`, `can't run jobs: <problem>`, `busy: <why>`.
3. The jobs that run, then those that wait, five at most: `maison node/test · pc-2 · test 1:12`, with the stage and the
   time so far, and `n/m` progress for plugins. When there are more, a line such as "3 more on the dashboard" opens it.
   Finished jobs are on the dashboard. The menu shows one only when the icon shows a failure: the job that failed, as
   `✗ maison node/test · pc-2 · 1:01 · 1 of 181 tests`. Each job has Open on the dashboard, Copy `maison logs <id>`, and
   Cancel while it is queued or running.
4. The local models, when one is loaded.
5. This machine, when it runs jobs: Any time, When asked or Paused, with the current one checked. When the icon isn't
   allowed to change that, there is only "Change on the dashboard".
6. Open dashboard, Setup for this computer, Notifications, and Quit.

## Notifications

A notification comes only when a `finished` message is `mine`: other machines' jobs are quiet, and so is a job that was
cancelled. Its title is "Maison: passed" or "Maison: failed", and its body is the headline ("maison node/test failed on
pc-2: 1 of 181 tests"). Clicking it opens `path`, the job or group page, on the dashboard.

Under Notifications in the menu you choose which jobs notify you:

- **Every job**, unless you choose something else.
- **Only failures**: a job that failed, timed out or ended with an error.
- **Off**.

The choice is yours on this computer, and your other computers keep their own. It is one word, `all`, `failures` or
`off`, in the file `notifications` in the indicator's folder. Turning the indicator off removes it. Your system's own
settings come first: if it doesn't let Maison notify you, no choice here changes that.

## Controls

Each control in the menu is one request to the coordinator:

- **Cancel** sends `POST /api/jobs/<id>/cancel`.
- **This machine's worker** sends `POST /api/machines/<machine>/mode` with
  `{"mode": "normal" | "on-request" | "paused"}`. The coordinator does it only when this machine's [per-user
  helper](helper.md) allows it: "Pause from the icon", under Extras in setup. It records the change in the settings
  history like a dashboard change. Paused means no new jobs at all, and running ones finish. Without that permission,
  the menu offers the dashboard's page for this machine instead (`modeLocked`).
- **Setup for this computer** opens this machine's own page in the browser, as opening Maison from the Start menu or
  Applications does. It says "this PC" on Windows and "this Mac" on macOS. It's missing where the program isn't: a
  release from the tarball on macOS and Windows.
- **Open dashboard**, with a key, gets a one-time link from `POST /api/signin-links` that signs the browser in.
  Without a key it opens the coordinator's URL. A job opens at `<url>/jobs/<id>`.

## Resource use

An indicator does nothing between frames: it wakes only when the coordinator sends one.
