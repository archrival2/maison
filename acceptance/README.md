# Acceptance suite

Black-box checks of a running Maison pool, through its CLI, REST and MCP endpoints only: what each feature
promises, checked against real machines. No machine is named anywhere. Each check picks workers from the pool's own
list (by OS, tools, placement) and skips, saying why, when the pool has nothing that fits: one machine, no .NET, no Mac,
no browser, and so on.

```bash
npm ci && npm run build
node acceptance/run.mjs                      # against the pool the CLI is set up for (maison login / maison config)
node acceptance/run.mjs --url https://host:7878
node acceptance/run.mjs --local              # a pool of its own on this machine
node acceptance/run.mjs --list               # the checks
node acceptance/run.mjs --only all-os,artifacts
```

The pool's address, key and pinned certificate are the CLI's own. The key needs `submit` and `read`. Some checks need
more, and skip without it.

| Option | |
|---|---|
| `--local` | Starts a coordinator and one worker on this machine, in a temporary folder on a free port, as a new install sets them up: keys and HTTPS on, an owner key, the CLI pinning the certificate on first use, the worker joining with a code. Its own sample repositories are trusted (`sandbox.trustedRepos`). Everything is removed afterwards. |
| `--temp-workers` | Allows checks that start short-lived workers on this machine and join them to the pool (a frozen worker, a brand-new worker, a job pinned to an offline worker). Needs a key that may make join codes (owner). Always on with `--local`. |
| `--agents claude,codex,copilot` | The agent fix-loop check: each agent, installed and signed in here, fixes a failing project through `maison mcp` alone. It costs. |
| `--report FILE` | Every result as JSON. |

Environment for the slower or owner-only checks:

| Variable | |
|---|---|
| `ACCEPT_KILL_COORDINATOR` | A command that kills the pool's coordinator (its service restarts it), for the crash check. |
| `ACCEPT_STAGING_URL` | A staging coordinator beside the pool, for the staging check. |
| `ACCEPT_GRACE_SEC`, `ACCEPT_SLOW=1` | The pool's pinned-offline grace, and permission to wait it out when it is long (default 600 s). |
| `ACCEPT_FLOOD`, `ACCEPT_KILLS`, `ACCEPT_PUSHES`, `ACCEPT_HUGE_MB` | Sizes: jobs in the slot flood (20), coordinator kills (10), pushes in a row (100), the oversized snapshot (250 MB). |
| `ACCEPT_KEEP=1` | Keep the work folder (samples, a local pool's data and logs). |

Exit code: 0 every check that ran passed, 1 a check failed, 2 the suite could not start.

## The checks

| File | What |
|---|---|
| `checks/10-core.mjs` | Many jobs at once onto one worker; the coordinator killed mid-job; a long chain of pushes and a brand-new worker; a frozen worker; cross-origin requests. |
| `checks/20-status.mjs` | `/api/status`; a worker on another build; a job pinned to an offline worker; staging; unknown socket messages. |
| `checks/25-discovery.mjs` | mDNS discovery from each Linux machine: 5 searches in a row with the single-file CLI (`maison discover`), each must find this coordinator; a machine not on the coordinator's network (WSL's NAT, a container) is skipped with its addresses. Not in `--local` (that pool doesn't announce itself). |
| `checks/30-agent-cli.mjs` | `maison run` to a verdict (Node, .NET); sandboxed builds; bounded waits; clear errors; the size guard; concurrent runs; MCP log and worker budgets. |
| `checks/40-features.mjs` | Every OS at once; artifacts (size and sha256); needs and on-request pins; worker paths; mutation testing split vs whole; Native AOT per target; screenshots across machines; Godot export; a macOS app in a checked .dmg; the dashboard keeping what you opened. |
| `checks/50-gateway.mjs` | The OpenAI-compatible `/v1`: models, a streamed answer from each, unknown models refused. Uses the official `openai` client when installed (`npm i -D openai`). |
| `checks/60-agents.mjs` | Opt-in: a coding agent fixes a failing project through the pool alone. |

A check is an object in a file's default export: `{ id, title, needs(ctx) -> reason to skip | undefined, run(ctx) }`,
with `local: false` when it can't run on a local pool. `ctx` (lib.mjs) has the CLI, REST, MCP, sample repositories and
temporary workers. Results are `ctx.check(name, ok, detail)` and `ctx.skip(name, why)`.
