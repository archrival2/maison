# MCP tools

This page is for anyone who connects a coding agent, or another program that speaks MCP, to a Maison pool. After reading
it, you can give Claude, Codex, GitHub Copilot and other AI apps Maison's tools, and you know what each tool does.

For a first try from start to finish, see
[Let your coding agent check its own work](how-to/let-an-agent-check-its-work.md).

## Set up `maison mcp`

Open Maison on the computer where you use the app, or run `maison setup`. Choose "Connect" or "Change" beside "AI apps".
The page lists the apps it finds: Claude, Codex, GitHub Copilot, Grok Build, Antigravity, Qwen Code, Kimi Code and
opencode, as desktop apps or on the command line. Choose "Connect" for each one you want. Then close the app and open it
again.

"Disconnect" on the same page takes Maison out of the app's settings.

From a script or over SSH, name the app. Maison shows the file and the lines it would change, then asks:

```sh
maison setup claude   # or codex, copilot, grok, antigravity, qwen, kimi, opencode
```

`--dry-run` shows the change and stops, and `--yes` makes it without asking.

Having the tools doesn't mean that an agent uses them. [Agent instructions](agent-instructions.md) adds a note to your
project that tells it to.

## If something goes wrong

These are the usual cases:

- The app doesn't show Maison's tools: close it completely, also from the menu bar or the taskbar, and open it again.
- Codex cancels a tool call, even with `approval_policy = "never"`: it does that when it can't ask you, as under
  `codex exec`. [Two lines in its settings](#settings-for-codex-and-opencode) approve Maison's tools.
- The app gives up on a call after a while: a call can take 50 seconds. The same section sets a longer limit.
- A tool is missing from the list: the key may not use it. `maison whoami` says what your key may do, and
  [the tables below](#the-tools) which scope each tool needs.
- "Not inside a git repository": the tool was called for a folder outside git. An app without a project
  folder starts in your home folder, so name the project's folder in your request.

## The tools

Maison offers its tools in two ways. `maison mcp` runs on your computer, can send your files and has every tool. The
pool also offers most of them [over HTTP](#connect-without-installing-maison). A key sees only the tools its scopes
allow: a `read` key sees the read tools, a `models` key only the model tools, and an owner key all of them. A profile
can take more away. Each tool's description in the client has its full arguments.

The tools for jobs are in this table:

| Tool | Scope | What it does |
|---|---|---|
| `run` | submit | Sends the git repository containing `path`, with its uncommitted changes, runs it and waits for the verdict. It also takes `shards`, `over` for a sweep, `allOs`, and with it `same`, for files that every system must write the same. `maison mcp` only |
| `job` | read | A job's or a group's verdict and summary, waiting up to `wait` seconds |
| `bisect` | submit | Finds the commit that broke a test, a command or a build, from a failed job or a folder. `maison mcp` only |
| `use_app` | submit | Opens a desktop app on Windows and macOS machines and sends back a picture of its window from each one. [Let an agent look at your app](how-to/look-at-your-app.md) shows how. `maison mcp` only |
| `submit_job` | submit | Queues a job for a pushed snapshot or a public `https://` git address, or a plugin, and returns its id at once |
| `get_logs` | read | A page of a job's output, cut to a budget with the omitted lines counted |
| `cancel` | submit | Stops a job, or every unfinished job of a group |
| `list_jobs` | read | The pool's recent jobs, newest first |
| `list_artifacts` | read | A job's kept files, their sizes and download URLs |
| `fetch_artifacts` | read | Unpacks a job's or a group's kept files into a folder. `maison mcp` only |

The tools for the pool, plugins and local models are in this table:

| Tool | Scope | What it does |
|---|---|---|
| `workers` | read | One line per worker: OS, state, busy slots, toolchains. `detail: true` gives everything |
| `rebench_worker` | settings | Measures an idle worker's CPU benchmark again |
| `list_plugins` | read | The plugins, their parameters, how they split and which machines can run each now |
| `run_plugin` | submit | Sends a plugin's input files and runs it split across the pool. `maison mcp` only |
| `list_models` | models | The loaded local language models and the machines serving them |
| `ask_local_model` | models | Sends a prompt to a local model; returns the answer or a request id |
| `get_answer` | models | The answer to an `ask_local_model` request |

The tools for coding agents on the pool are in this table. [Sandbox](sandbox.md) explains how those agents run.

| Tool | Scope | What it does |
|---|---|---|
| `list_agents` | read | Which coding agents the pool offers, and where |
| `list_sessions` | read | The agent sessions people run on the pool's machines, for those that share them |
| `start_session` | submit | Starts an interactive agent session on a pool machine. `maison mcp` only |
| `session_send` | submit | Sends a message to a live session and waits for the answer |
| `session_control` | submit | Reads, approves, denies or interrupts a live session |
| `delegate` | submit | Gives an agent a task: ask, review or patch. `maison mcp` only |
| `compete_fixes` | submit | Several agents each make a patch; the passing ones are ranked. `maison mcp` only |
| `agent_pipeline` | submit | One agent implements, the tests run, another reviews, repeat. `maison mcp` only |

`maison mcp` also has one tool per plugin that declares a command, with the plugin's parameters as arguments. A key
needs the submit and read scopes to see them. The built-in plugins give `render`, `blender`, `encode`, `ffmpeg`,
`transcode_audio`, `generate_image`, `lora`, `screenshot`, `screenshot_app`, `apple_app`, `container_image`,
`godot_export`, `mutate` and `release`. Each does what `run_plugin` does for its plugin; [Plugins](plugins.md) has
the plugins. When the coordinator can't be reached as `maison mcp` starts, it has no plugin tools, and `run_plugin`
works once the coordinator is back.

`render` and `blender` answer with a picture once they have passed: up to 12 of the run's PNG files in one, each with
its frame number or name. `job` does the same for such a run. With `compare`, the pictures of an earlier run are above them.
This works in `maison mcp` only.

The read tools are marked read-only for the client. `cancel` and `session_control` are marked destructive, and the
agent tools are marked open-world.

## What the tools return

Every result has a text block written for the agent to read: a short summary with the verdict on its first line.
For example `passed: web node/test on worker-1 in 12 s (41 tests passed)`, or for a failure the counts and then the
failing tests with file:line.
The text is a summary rather than JSON because an agent reads it and acts on it, and a verdict first is what it needs
to decide the next step. A dump of every field would cost far more tokens and bury the verdict.

Every tool also returns the same result as data, in `structuredContent`, and declares its schema. For a job that's
the verdict, the job or group id, the test counts, the first failures, and the next call while it isn't over. The
verdict is `passed`, `failed` or `error` once a job is over, `queued` or `running` before, and `accepted` for a dry
run. `get_logs` gives the lines and the offset that reads the next ones. A session tool gives the session's status,
its latest events and the approvals it waits for. A client that acts on the result without reading it can use the
data. The schemas are in `packages/shared/src/mcp-results.ts`, and a test checks the results against them on both
servers: `maison mcp` and the coordinator's `/mcp`.

A tool's description names another tool only in backticks, and only one the same client can call. A key with the
read scope sees no description that tells it to call `cancel`. The server's instructions are written for the tools
the client has, so they name only those too. A profile's tool list must keep the tools its tools name: see
[profiles](settings.md#profiles). A test checks this for each set of scopes a key can have, and for profiles.

No call waits more than 50 seconds, and the default is 25. A job still running returns its id and the call to make next.
Errors are tool errors in plain English.

## What setup writes

Each agent gets this entry. The command is `maison`, or the full path to it when setup knows it:

- Claude Code: setup runs `claude mcp add-json --scope user maison` with a stdio server, command `maison` and
  argument `mcp`. By hand, `claude mcp add --scope user maison -- maison mcp` does the same.
- Codex: setup writes a `[mcp_servers.maison]` table to `~/.codex/config.toml`.
- Copilot CLI: setup adds `maison` to `mcpServers` in `~/.copilot/mcp-config.json`, with all its tools allowed.
- Grok Build: setup adds it to `mcpServers` in `~/.cursor/mcp.json`. The app was called Cursor and kept that file, and
  the `grok` command reads it too.
- Antigravity: to `mcpServers` in `~/.gemini/config/mcp_config.json`, for the app, the IDE and the `agy` command.
- Qwen Code: to `mcpServers` in `~/.qwen/settings.json`.
- Kimi Code: to `mcpServers` in `~/.kimi-code/mcp.json`. The older Kimi CLI has another file and isn't covered.
- opencode: setup adds `maison` to `mcp` in `~/.config/opencode/opencode.json`.

`maison mcp` uses the key that `maison login` saved. It finds the pool from `MAISON_URL` or the saved address, and
trusts its certificate by the saved pin, as the `maison` command does.

For any other client, add a stdio server with the command `maison` and the argument `mcp`. On a machine without an
installed CLI, `node /path/to/maison.mjs mcp` works too. `npm run build` writes that file,
`packages/cli/dist/maison.mjs`: the whole CLI in one file. It runs on any machine with Node 22.19.0 or newer
(on Node 24, 24.5.0 or newer; not Node 23), and nothing else is needed.

`maison mcp --profile P` applies a settings profile, which can narrow the tools and models a client sees.
[Settings](settings.md) describes profiles.

Relative paths in tool calls, such as `run`'s `path` (default `.`), resolve against the client's first MCP root when
the client shares roots. Otherwise they resolve against the folder the server started in. A folder outside git is
refused.

## Settings for Codex and opencode

Codex needs two lines more than setup writes. They approve Maison's tools and give a call room for the 50 seconds it may
wait. In `~/.codex/config.toml`:

```toml
[mcp_servers.maison]
command = "maison"
args = ["mcp"]
default_tools_approval_mode = "approve"
tool_timeout_sec = 70
```

opencode needs a longer limit for the same reason. In the project's `opencode.json`, or in
`~/.config/opencode/opencode.json`:

```json
{
  "mcp": {
    "maison": { "type": "local", "command": ["maison", "mcp"], "enabled": true, "timeout": 70000 }
  }
}
```

opencode can also use a local OpenAI-compatible model server as its model, through a `provider` entry with
`"npm": "@ai-sdk/openai-compatible"` and `options.baseURL`. Codex 0.178 can't. It no longer accepts
`wire_api = "chat"`, and some servers serve only `/chat/completions`.

## Connect without installing Maison

The coordinator, the machine that runs the pool, serves MCP over HTTP at `/mcp`. It can't see the files on your
computer. So code gets there with `maison push` first, and the tools that send or unpack files aren't there. On a
computer with Maison, `maison mcp` is the better choice.

An agent there calls `submit_job` with the `bundleId` that `maison push` gives, such as
`submit_job({bundleId, type: "dotnet", action: "test"})`. It then calls `job({jobId, wait: 50})` until the job is over.
[Job reference](job-reference.md) lists the types, actions and requirements.

A new pool uses HTTPS and keys, so a client sends a key as `Authorization: Bearer KEY`:

```sh
claude mcp add --scope user --transport http maison https://mac-mini:7878/mcp \
  --header "Authorization: Bearer KEY"
```

Make one key per client, with only the scopes it needs, on the coordinator's machine:

```sh
maison coordinator key create claude-laptop --scopes read,submit
```

The certificate comes from the coordinator's own certificate authority. An HTTP client has to trust that authority,
as [Keys, sign-in and HTTPS](access.md) explains. `maison mcp` doesn't need to, because it uses the CLI's pin. A pool
that runs without keys, on plain HTTP, serves `http://<coordinator>:7878/mcp` and needs no header.

`/mcp/p/NAME` is `/mcp` with the profile NAME applied.

Maison doesn't use the OAuth sign-in that the MCP spec describes for servers on the internet. The coordinator runs on
the owner's own network, and there's no outside account to sign in with. The owner makes one key per client, with
only the scopes it needs (`maison coordinator key create NAME --scopes read,submit`), and can revoke each key without
touching the others.

## Protocol version

Both servers use the MCP TypeScript SDK 1.x, which speaks the protocol up to the 2025-11-25 revision. The 2026-07-28
revision is only in the SDK's version 2, a set of new packages that needs a migration. A client and server agree on
a revision both speak when they connect, so a client keeps working with Maison while it also speaks 2025-11-25.
Version 1.x gets fixes for at least six months after version 2's release in July 2026.
