# The per-user helper

This page is for a pool owner, or a person whose machine is a worker, who wants Maison features that need the
signed-in user's own session. After reading it you can turn on only the features you want, and know what
the coordinator can and can't ask the helper to do.

Maison's worker runs as a service. On some machines that is a separate account or the system account, and it never
sees the desktop user's session. These features need exactly that session:

- starting a user-level service, such as a local image server that the user runs from their own folder;
- reading coding agents' session stores, so the dashboard can list and follow them;
- starting coding-agent sessions as this user, with this user's own sign-in;
- taking screenshots of desktop programs;
- opening an app for an AI agent, which looks at its window;
- letting the [desktop indicator](indicators.md) set this machine's worker to normal, to run only when asked or
  paused.

The **helper** is a small program for these features. It runs as the signed-in user, once per machine and user. It
has its **own key** (scope `helper`), separate from the worker's key and from client keys. That key can open the
helper's socket to the coordinator and nothing else: no jobs, no status, no code.

**Every feature is off until the user turns it on** for themselves, and a service can be started only
if it is listed there by name. The coordinator can ask the helper to start, stop or report a listed service. It
can't run anything else through it. A machine's page on the dashboard says which
features its user turned on, and the state of its services. Without a helper, everything else in Maison works.

## Turn features on in setup

Open Maison on the machine, from its app menu, the indicator's Setup item or with `maison setup`, and choose
**Extras**. Each feature is a switch:

| Switch | Feature in `helper.json` |
|---|---|
| Pause from the icon | `workerMode` |
| See your AI sessions on the dashboard | `agentSessions`, with its folders |
| Start AI sessions from the dashboard | `agentStart`, with its folders |
| Take screenshots of your apps | `screenshots`, with its folders |
| Let agents open and look at your apps (Windows and macOS) | `apps`, with its folders. "Also open programs that jobs send" is its `sent` |
| Start ComfyUI when a job needs it, Other programs | `services` |

The first switch asks the pool to let the helper in. Setup and the dashboard show the same code, and the owner approves
it once for that machine and user. The machine that runs the pool approves its own. Setup then writes `helper.json`,
installs the helper and starts it. Turning the last switch off removes the helper and keeps its key.

Setup finds a ComfyUI in the usual folders: the portable build for Windows, or a clone with a Python environment
called `venv` or `.venv`. It starts ComfyUI for this machine only, on 127.0.0.1. "Other programs" is for a server
that a plugin of yours uses. Its name must be the name of the plugin's tool.

Setup keeps what you wrote in `helper.json` yourself, except comments. When it removes a program's entry, the file from
before is in `helper.json.bak`.

## Set it up by hand

Run these as the user who should run the helper:

```bash
maison helper init                         # writes helper.json, every feature off
maison helper init --join K7QF-29XD-M4PL   # or with a join code from the dashboard's Access page
maison helper install                      # start it at every sign-in, and now
maison helper status                       # whether it runs, its coordinator and features
maison helper uninstall
```

`maison helper init` also takes `--url` for the coordinator's address and `--machine` for the worker on this machine
that it belongs with.

Without a join code, and when the coordinator requires keys, the helper asks to join by itself. It appears on the
Access page with its machine's name and a code that it also writes to its log. Approving it gives it its own key, which
works only for that machine and which it saves in `helper.json` (mode 600). A join code is refused for a machine that
has a helper already, because nobody would see whose it is: start the second one without a code.

`install` registers the helper the usual way for each OS. No administrator rights are needed:

| OS | What | Where |
|---|---|---|
| macOS | a LaunchAgent in the user's own launchd domain (a login item) | `~/Library/LaunchAgents/io.github.archrival2.maison.helper.plist` |
| Windows | a scheduled task at the user's logon, least privilege, no console window | task "Maison helper" |
| Linux | a systemd user unit | `~/.config/systemd/user/maison-helper.service` |

`--name` installs it under another name, for a second helper. `--dry-run` prints the file and commands and changes
nothing.

## helper.json

The file lives in the user's own folder:

- macOS: `~/Library/Application Support/maison-helper`
- Windows: `%LOCALAPPDATA%\maison-helper`
- Linux: `$XDG_CONFIG_HOME/maison-helper`, or `~/.config/maison-helper`
- anywhere else when `MAISON_HELPER_HOME` is set

It uses the same format as Maison's other files: JSON with comments and a `schemaVersion`, described in
[file-format.md](file-format.md). Its schema is `schemas/helper.schema.json`. The helper reads it again when it
changes, with no restart. This example turns every feature on:

```jsonc
{
  "schemaVersion": 1,
  // Which worker's machine this helper serves.
  // The default is the local worker.json's workerId, else the host name.
  "machine": "pc-1",
  "features": {
    "services": {
      "enabled": true,
      // Services may only start in these folders.
      "folders": ["C:/Users/me/ComfyUI"],
      "allow": {
        "comfyui": {
          "command": ["C:/Users/me/ComfyUI/.venv/Scripts/python.exe", "main.py",
                      "--listen", "127.0.0.1", "--port", "8188"],
          "cwd": "C:/Users/me/ComfyUI",
          "url": "http://127.0.0.1:8188",
          "healthPath": "/system_stats",
          "startTimeoutSec": 180
        }
      }
    },
    // Lets the desktop indicator set this worker to normal, on request only or paused.
    "workerMode": { "enabled": true },
    // Lets the dashboard list this user's coding-agent sessions in these folders, read-only.
    "agentSessions": { "enabled": true, "folders": ["/home/me/src/app"] },
    // Lets the dashboard and MCP start coding-agent sessions here, as this user,
    // in snapshots of these folders.
    "agentStart": { "enabled": true, "folders": ["/home/me/src"],
                    "approvalTimeoutSec": 300, "maxSessions": 3 },
    // Lets screenshot-app jobs start programs here, as this user, and picture their window.
    "screenshots": { "enabled": true, "folders": ["/home/me/apps"],
                     "sent": false, "timeoutSec": 60 },
    // Lets agents open programs here, as this user, and look at their windows.
    "apps": { "enabled": true, "folders": ["/home/me/apps"], "sent": false }
  }
}
```

A service the helper starts runs in its own process group, with its output in `logs/<name>.log`. It keeps running
when the helper restarts for an update. The helper stops only what it started itself. A server that answers but was
started by hand is reported as `external` and left alone.

## Agent sessions

With `agentSessions` on, the helper reads the agents' own session files as its user, every 2 s:

| Agent | Where | What it reads |
|---|---|---|
| Claude Code | `~/.claude/projects/*/*.jsonl` (`CLAUDE_CONFIG_DIR`) | the `cwd`, user and assistant messages, tool calls, end of turn |
| Codex | `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` (`CODEX_HOME`) | `session_meta` (cwd, id), messages, tool calls, task started and complete |
| Copilot CLI | `~/.copilot/session-state/<id>/events.jsonl` (`COPILOT_HOME`), `workspace.yaml` | its cwd and name, messages, turn start and end, shutdown |

The `stores` field of the feature moves any of these folders. The helper reports a session only when its project
folder is inside one of `folders`, so with no folders it reports nothing. It also reports only sessions active
within `days`, by default 7. For each session it reports the agent, project, id, start, last activity, state and its
last 5 messages, each cut to 500 characters. The rest of a session is read only when someone follows it on the
dashboard, and a session outside the folders can't be read that way either. Each line of a file is read on its own
and anything not understood is skipped, so a corrupt file or a new format leaves out that session only.

The helper works out a session's state from its file:

- **active**: a turn in progress with output in the last 2 minutes;
- **waiting for you**: a turn that finished in the last 30 minutes;
- **idle**: quieter than that;
- **finished**: a session that shut down, which only Copilot records.

Claude Code's hooks give the state exactly. `maison helper hooks install` adds a hook to `~/.claude/settings.json`
for SessionStart, UserPromptSubmit, PostToolUse, Notification, Stop and SessionEnd. A Notification is a permission
prompt, so the session is waiting for you. A backup of the settings file is kept next to it. Each hook runs `maison
helper hook`, which posts the event to this helper on 127.0.0.1 and always exits 0, so it never gets in the agent's
way. No key is written into the agent's config. `maison helper hooks remove` takes exactly those hooks out again,
and `--settings FILE` names another settings file.

## Sessions started from the dashboard

With `agentStart` on, the coordinator can ask this helper to start Claude Code, Codex or Copilot CLI as this user,
with this user's own sign-in. A session starts from the dashboard's **Sessions** page or the MCP tool
`start_session`. The page offers the git repositories inside `folders`, down to three levels below each one.

### Where a session works

A session works in a snapshot, never in the folder itself. The snapshot is a shared clone of a repository, either at a
folder inside `folders` or from a client's push. A folder's uncommitted changes and new files are committed in the
clone. New links to folders, links that lead nowhere, and other git repositories or worktrees inside the folder aren't
copied, and the session names them. Snapshots live under `<helper home>/msessions/<id>/work`. The session's change is
the diff from that commit. It comes back to the coordinator, which keeps it when the session ends, and it is never
applied anywhere. The snapshot is deleted 14 days after the session ended, with the files in it that git ignores. From
then on the session can't be continued. Its change also stays on that machine, in
`<helper home>/msessions/<id>/changes.diff`. A snapshot stays when that diff would not hold everything, and the
helper's log says why:

- It has commits that its last state doesn't have, such as on a branch the agent left, amended ones or a stash.
- It has a repository of its own inside, another git worktree, or changed files in Git LFS.
- Other files were left beside it.

### How each agent runs

Each agent runs over its own CLI's native streaming protocol. Only Copilot speaks the Agent Client Protocol (ACP)
natively, and Claude Code and Codex would need adapters outside their CLIs.

| Agent | Command | Protocol |
|---|---|---|
| Claude Code | `claude --print --input-format stream-json --output-format stream-json --permission-prompt-tool stdio` | stream-json; permission prompts as `can_use_tool` control requests, answered allow or deny; `interrupt` control request |
| Codex | `codex app-server` | JSON-RPC: `thread/start` (read-only sandbox, approval policy `untrusted`), `turn/start`, `turn/interrupt`; command and file-change approval requests |
| Copilot CLI | `copilot --acp` | ACP: `session/new`, `session/prompt`, `session/cancel`; `session/request_permission` |

The helper looks for each agent on PATH, in its installer's folder, or at `agents.<name>` in `helper.json`. It offers
an agent it finds that prints its version and says it is signed in. `agents.<name>: false` never starts that agent.
The Sessions page and `list_sessions` give the reason for each agent that can't start, and that never affects the
others. After signing in to one, choose "Check again" on the page. At most `maxSessions` sessions (default 3) run at
once. Turning `agentStart` off stops this helper's running sessions.

### Approvals and budgets

Claude Code runs Read, Glob and Grep in the session's folder without asking, and never the web tools. Every other
Claude Code tool, every Codex command or file change, and every Copilot tool asks on the dashboard. Codex must be 0.149
or newer: older versions read files without asking, so the helper doesn't start them. No answer within
`approvalTimeoutSec` (default 300) is a deny, and stopping the session denies what is waiting.

A session has budgets for turns, minutes, tokens, dollars (Claude Code) and credits. Past one, the session is
stopped and says why. The default is the owner's `agents.budget`, else 50 turns and 60 minutes. Sessions count
toward `agents.daily` together with agent jobs, and a session started by an agent obeys `agents.maxDepth`.

### Continuing a session

A session started from the dashboard that has ended can go on in a new one, from its page or with `POST
/api/msessions/<id>/continue`. The new session knows what was said, starts from the first one's snapshot and counts its
changes too.

A session the user opened on the machine can be continued from its page too, or with `POST
/api/sessions/<machine>/<agent>/<id>/continue`. That works only when the session is idle or finished, never while
it is open (active or waiting) in another program. It runs on a copy, and the original files are only read:

- Claude Code resumes a copy of the session file in the snapshot's project with `--fork-session`, under a new id.
- Codex forks the thread with `thread/fork`.
- Copilot loads a copy of the session's folder under a new id.

To reach an open Claude Code session from elsewhere, use its own Remote Control (`/remote-control`).

### Keys

A new coordinator requires keys (`requireAuth: true`), and then starting and steering a session needs a key with
the `submit` scope. No opt-in is needed.

On a coordinator that runs without keys (`requireAuth: false`), anyone who can reach it could start an agent on this
user's sign-in. The helper then starts none, and says why on the Sessions page and in `list_sessions`. It also starts
none when it reaches the coordinator over plain HTTP without a pinned key, even if the coordinator says it requires
keys: anyone on the network could say that. Join or pair the helper with the coordinator's HTTPS address.

The user can accept either risk by writing `"allowWithoutAuth": true` in `agentStart` in their own `helper.json`. A
session never writes it for them. The machine is then named with a warning on the Sessions page, and marked "without
keys" in `list_sessions` and in the agent list.

## Desktop screenshots

With `screenshots` on, `maison screenshot-app` jobs can ask this helper to start a program as this user. The helper
waits for its first window, takes a picture of the window, and stops the program and everything it started. The machine
counts for those jobs only while the helper is connected and pictures can be taken there. The helper finds that out
without opening a window. When the answer is no, it says why, that machine never gets the job, and the helper looks
again every minute.

These settings decide which programs run and how long they get:

- `folders`: only programs inside these folders, given by their full path, may run.
- `"sent": true`: programs sent with a job may run too. Their folder is fetched into a folder of the helper's own,
  run, and deleted. Anyone who may submit jobs could then run a program as this user for a moment, so it is off by
  default. On a coordinator that asks no one for a key, or one the helper can't check over plain HTTP, it also needs
  `"allowWithoutAuth": true` in `screenshots`, which only the user sets.
- `timeoutSec` (default 60): how long a program may take to show its window.

The helper takes the picture with no program compiled or installed for it:

- macOS: `screencapture`. The helper needs the Screen Recording permission, in System Settings > Privacy & Security >
  Screen Recording. macOS asks for it when you turn the feature on.
- Windows: UI Automation and .NET's own drawing classes, through PowerShell. PowerShell 7, where installed, is
  per-monitor DPI-aware, so a scaled display gives the window's true bounds. Windows PowerShell 5.1 can't be, and
  the self-test says so.
- Linux: `xdotool` and ImageMagick's `import` on an X11 desktop. Wayland desktops don't let programs take pictures of
  other windows.

The picture is of the window only. A borderless window keeps each OS's title bar out of the comparison;
`test/fixtures/avalonia-sample` is one.

## Open apps

With `apps` on, this helper can open a program as this user, keep it open and take pictures of its windows. `maison app`
and the AI tool `use_app` ask for that, and [Let an agent look at your app](how-to/look-at-your-app.md) shows how. It
works on Windows and macOS. A Mac needs the same Screen Recording permission as for
[desktop screenshots](#desktop-screenshots).

These settings decide which programs may be opened:

- `folders`: programs inside these folders, given by their full path.
- `"sent": true`: also programs that a job sends or an earlier job kept. Their files go into a folder of the helper's
  own, which is deleted when the app closes. Anyone who may submit jobs could then run a program as this user, so it is
  off by default.

The helper keeps to these rules, and no setting changes them:

- The coordinator has to ask for keys, and the helper has to have checked who it is, over HTTPS with a pinned key.
- An app opens only when nobody has used the mouse or keyboard for 5 minutes and the screen is unlocked.
- The helper closes the app and everything it started as soon as someone uses the machine or the screen locks. It also
  does so when nobody asked for a step in 10 minutes, after an hour, and when it loses its connection to the
  coordinator. If the helper itself stops, the app closes too.
- One app is open at a time. A `screenshot-app` job waits until it's closed.
- A picture has the app's own windows only, and the rest of it is black. Each window is taken by itself, so another
  program in front of it or behind it isn't in the picture.

Each machine's part is a job, with its steps in the log. The pictures are kept as long as other results.

## How it reaches the coordinator

The helper reaches the coordinator at `coordinatorUrl` in `helper.json`. If that is not set, it tries `MAISON_URL`,
then the local worker's `worker.json` when this user can read it, then mDNS. With HTTPS, it uses the key
that the local worker pinned, or else pins the first it sees. A coordinator found by mDNS gets no key and no join code
from a helper without a pin.

## Updates and rollbacks

`maison helper run`, which the login item starts, is a small supervisor around the helper. When the installed build
changes because Maison was updated or rolled back, the supervisor restarts the helper on the new build within about
15 s. Updates need no extra step for it. The sessions it runs end first and say why; they can be continued. If it stays
behind,
[Settings, Updates](updating.md#update-every-machine-from-the-dashboard) says so and can restart it. Its log is
`logs/helper.log`. `maison helper run --console` writes the log to the terminal too.

## When it's missing

The rest of Maison never depends on a helper. A feature that needs one says why it can't run, for example:

- `no helper is running on pc-1 (not installed, or stopped). To turn it on, open Maison there and choose Extras`
- `the helper on pc-1 is not connected: its key was revoked 2 min ago`
- `services is turned off in the helper's settings on pc-1 (features.services.enabled in helper.json). To
  turn it on, open Maison there and choose Extras`
- `the helper on pc-1 doesn't allow the services entry "comfyui" (features.services.allow in helper.json)`

## Revoking it

Revoke the helper's key on the Access page, or with `maison coordinator key revoke "helper <id>"` on the
coordinator's machine. Its socket closes at once, or within 2 s when the key is revoked from another process. The
helper then forgets the key and asks to join again. It does nothing until the owner approves it.

## API

The coordinator has these helper routes, with the scope each needs:

- `GET /helper`: the helper's WebSocket. It needs a key with the `helper` scope, unless the coordinator runs without
  keys.
- `GET /api/helpers` (read): the connected helpers and the ones that left recently, with the reason.
- `POST /api/helpers/<machine>/services/<name>/start|stop|status` (settings): asks that machine's helper.
- `GET /api/msessions` (read): the sessions, where each agent can start and why not, and each machine's projects.
- `POST /api/msessions/check` (submit): has the machines look again for agents and projects.
- `POST /api/msessions` `{agent, prompt, path | bundleId, machine?, model?, budget?}` (submit): starts a session.
- `GET /api/msessions/<id>?after=N&wait=S` (read): its events after N, waiting up to S seconds for new ones.
- `POST /api/msessions/<id>/send {text}`, `/approve {approvalId, allow}`, `/interrupt` and `/stop` (submit).
- `POST /api/msessions/<id>/continue {prompt, budget?}` (submit): goes on with one that has ended, in a new session.
- `GET /api/msessions/<id>/diff` (read): the session's change.
- `POST /api/sessions/<machine>/<agent>/<id>/continue {prompt}` (submit): continues a session the user started.
- `POST /api/machines/<machine>/mode` `{"mode": "normal" | "on-request" | "paused"}` (submit): the indicator's
  toggle. It is refused unless that machine's helper has `workerMode` on.
