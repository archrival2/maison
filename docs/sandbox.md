# Job isolation and coding agents

This page is for the owner of a Maison pool and for anyone who runs untrusted code or coding agents on it. After
reading it you know which jobs run sandboxed and what a sandboxed job can reach on each OS. You can also ask, review
and patch with an AI coding agent on the pool's machines.

## Which jobs run sandboxed

A job that isn't sandboxed runs as the worker's user, with that user's view of the machine. These jobs run
sandboxed:

| What asks for it | Which jobs |
|---|---|
| `maison run --sandbox`, or `sandbox: true` in the MCP `run` and `submit_job` tools | that job |
| an agent job | always |
| a client whose profile has `"sandbox": true` | all its jobs, and the client can't turn it off |
| `sandbox.untrustedRepos: "sandbox"`, set on the Settings page or in `coordinator.json`; off by default | every job of a repository not in `sandbox.trustedRepos`, and `maison ffmpeg` from anyone but the owner |

`sandbox.trustedRepos` takes repository names as they were pushed, with `*` wildcards. Plugins run the owner's
approved tools, so this setting doesn't affect them. The exception is a plugin that takes any arguments, such as
`ffmpeg`, because its sender decides what the tool does. `sandbox.allowHosts` adds hosts that sandboxed jobs may reach:

```jsonc
"sandbox": {
  "untrustedRepos": "sandbox",
  "trustedRepos": ["maison", "my-game-*"],
  "allowHosts": ["npm.internal.example:8443"]
}
```

A trusted repository is pinned to its first commit, so naming a later push after it isn't enough to leave the
sandbox. [SECURITY.md](../SECURITY.md#jobs) has the details.

## Trusting a repository

This applies only when `sandbox.untrustedRepos` is on. A pool with no sandbox for a job, such as one made only of
Windows machines, then can't run it until its repository is trusted. The first `maison run` in that repository then
asks:

```text
my-app is new to your pool. If it is your own code, or code you trust, its jobs can run like any
program you start yourself. Maison asks this once for each repository.
Do you trust my-app? [y/N]
```

Yes adds the repository to `sandbox.trustedRepos` and runs the job. Maison asks only at a terminal, and only someone
whose key may change the pool's settings. Scripts, coding agents' tools and other keys get an error that says how the
owner can trust the repository. While the rule is on, the dashboard's Settings page lists them under Jobs, as
"Trusted projects", and you can add or remove one there. Trust is kept for the repository's first commit, so the
repository needs at least one.

## What a sandboxed job can reach

A sandboxed job runs on a macOS or Linux worker with these limits:

- The file system is read-only, input files included. The exceptions are the job's checkout, its job folder (results
  and a private temp folder) and a package cache. Each repository has its own cache for its sandboxed jobs, so nothing
  a job downloads reaches trusted jobs or another repository's.
- The home folder is empty apart from an allow-list, which the job can only read. The list is the `PATH` entries
  under home (`~/.dotnet`, `~/.cargo/bin`, never their parent folders) and the toolchain roots the environment names
  (`DOTNET_ROOT`, `RUSTUP_HOME`, `GOROOT`, `JAVA_HOME`, and `~/.rustup` with rustup's shims). It also has node's
  own install and the worker's folders when they are in home, and the worker's `sandboxReadable` entries.
- Nothing else in home can be read, whatever app keeps it: snap and flatpak data, browser profiles, keyrings,
  password stores, and `~/.gitconfig` with its credential helpers. git, npm and the other tools run with no user
  config. Outside home, the machine's credential folders and the worker's config and key are hidden too.
- The network is closed except for the worker's egress proxy. The proxy lets the job reach only its toolchain's
  package registries, which each adapter lists in its `network` (npm, NuGet, PyPI, Go's proxy, crates.io,
  Maven and Gradle, and others), plus the coordinator's `sandbox.allowHosts`. Anything else is refused and listed
  in the result as "network refused: ...".
- On Linux, the job gets nothing of the desktop session. It has a private `/run` and `/tmp`, so no session or
  system bus, no logind, GDM, NetworkManager or `systemd --user`, and no ssh-agent or X11 sockets. Services that listen
  elsewhere, such as LXD, are hidden too. It has its own network, process and IPC namespaces.
- The job always gets a fresh checkout, never a warm workspace another job will reuse.

## How each OS sandboxes jobs

macOS uses its built-in Seatbelt (`sandbox-exec`). Linux uses bubblewrap (`bwrap`), which the deb and the
rpm bring along. If you installed from the tarball, install the package `bubblewrap` and restart the worker.
A worker proves its sandbox when it starts, and then has the fact `sandbox=seatbelt` or `sandbox=bwrap`.

Sandboxed jobs need that fact. When no worker has it, the job is refused at once.
To turn the sandbox off on one worker, set `"sandbox": false` in its `worker.json`. GPUs aren't available inside
the Linux sandbox.

## Windows has no sandbox

Sandboxed jobs are never placed on Windows workers, and Maison refuses them at once rather than running them
unsandboxed. So a Windows-only pool can't run anything from an untrusted repository. A pool of Windows machines and
Macs can't run untrusted .NET tests, for the reason in the next section.

There are three ways around it:

- [trust the repository](#trusting-a-repository);
- add a Linux machine;
- run a worker in WSL on the Windows machine, which brings bwrap.

## .NET tests on a Mac

macOS's sandbox blocks the local sockets that .NET uses between its own processes. Maison doesn't loosen the
sandbox for .NET, because that would open the machine's local services to the job. So on a Mac, a sandboxed .NET
build, restore, publish or pack runs in one process (`-m:1 --disable-build-servers`).

Sandboxed .NET tests need a Linux machine's sandbox. On a pool without one, they are refused at once with exit code
2 and this message:

```text
this job runs sandboxed ..., and .NET tests can't run in macOS's sandbox (...). Trust the repository
(sandbox.trustedRepos in the coordinator's settings) or add a machine whose sandbox can run it
```

A custom command that hits the same limit, such as `--type shell --command "dotnet test"`, fails within seconds
with that advice instead of waiting out its timeout. A Mac-only pool builds any repository's .NET code, but runs
.NET tests only for trusted repositories. To test untrusted ones, add a Linux machine or a worker in WSL.

## Coding agents on the pool

Maison runs three AI coding agents: Claude Code, Codex and Copilot CLI. A worker looks for each one on `PATH`, in
its installer's usual folders (`~/.local/bin` and npm's), or at the path in the worker's `agents.<name>` setting.

A worker offers an agent only when all of these hold:

- the agent's CLI prints its version;
- the CLI says it is signed in (`codex login status`, `claude auth status`);
- the CLI starts in the sandbox too.

The worker then has a fact such as `agent.codex=0.178.0`, which places agent jobs. With no machine offering the
agent, the job is refused: "agent unavailable: no machine offers codex ...". `maison agent list` and the MCP tool
`list_agents` show where each agent is offered. Where an agent is installed but not offered, they give the reason.

Every agent job runs in the sandbox, on a snapshot of the repository, with network only to its provider. It has a
config folder of its own (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`) that holds only a copy of the sign-in. So an agent
steered by a prompt in the repository can't add hooks or MCP servers to the user's real agent config, which it
can't read or write.

The copy of a Codex or Claude Code sign-in leaves out the token that renews it, so it stops working after some hours or
days. Copilot CLI has one token without an end, and an API key has no end either. The copy is removed before the
project's own tests run, its values are hidden in the job's output, and nothing goes back to the user's config. When
the sign-in has run out, the worker first asks the agent one short question outside the job, as the user, and the agent
then renews it itself. If that fails, the job says so: use the agent on that machine once.

Codex also runs with its own `workspace-write` sandbox. Claude Code runs with edits and test commands allowed, and
with no settings or MCP servers from anywhere.

## Ask, review and patch

Each agent command has a mode:

| Command | What the agent gets | What comes back |
|---|---|---|
| `maison agent ask "QUESTION"` | the snapshot, read-only | its answer |
| `maison agent review "WHAT TO LOOK AT"` | the change applied to the snapshot, read-only | findings: file:line, severity, what and why |
| `maison agent patch "TASK"` | the snapshot, which it edits | the diff, never applied |

Every mode takes `--agent claude|codex|copilot|auto` and `--path DIR`, a folder in the repository that defaults to
the current folder. `review` reviews your uncommitted changes, or the diff in `--diff FILE`. For example:

```bash
maison agent ask "where are retries handled?"
maison agent review "look for races" --diff change.diff
maison agent patch "fix the failing test" --agent codex --test "npm test"
```

A patch comes back as the artifact `maison-patch.diff`, and the CLI saves it in `maison-patch-<job>/results/`.
Nothing is applied to your checkout: read the diff, then `git apply` it. `--test "npm test"` runs the command on the
patched copy, and the job passes only when the command does.

MCP clients use `delegate(agent, mode, task, path, budget)` for the same three modes.

## Budgets and daily caps

Every agent task has a budget, set with these options:

- `--turns N` and `--minutes N`;
- `--tokens N`;
- `--cost USD`, for Claude Code;
- `--credits N`, for Copilot CLI.

The default is the owner's `agents.budget` in `coordinator.json`, or else 30 turns and 20 minutes. A runner inside
the sandbox reads the agent's own output as it goes: Claude Code's stream-json and Codex's `--json` events. It
counts turns and tokens, and stops the agent when it goes over. The job then fails with "the agent was stopped: over
its turn budget (3)".

Every result reports what the agent used: turns, tokens, dollars or credits, and time. It never includes the
agent's transcript.

The owner sets these limits in `coordinator.json`:

- `agents.daily`: runs and minutes for each agent since midnight;
- `agents.maxDepth`: how deep a chain of delegations may go, 3 by default;
- `agents.chainJobs`: how many agent jobs one chain may start, 20 by default;
- `agents.chainBudget`: a chain's total minutes, tokens, dollars and credits, 120 minutes by default.

Every agent job carries a chain id.

## Compete and pipeline

Two flows build on a patch task with a test command. Each one is a group with an id that starts with `g-`.

`maison agent compete` has several agents each make a patch at once:

```bash
maison agent compete "fix the flaky test" --test "npm test"                     # the best 2 agents
maison agent compete "fix it" --test "make check" --agents claude,codex
```

Each patch is tested on its own copy, and the passing ones are ranked. The least risky comes first: a patch that
edits tests is risky, and one with many files or lines, or mostly deletions, is medium. Then the smallest, then the
cheapest. `--count N` picks N agents for you, 2 by default.

`maison agent pipeline` has one agent implement and another review:

```bash
maison agent pipeline "add retries to the client" --test "npm test"
maison agent pipeline "port to v2" --test "go test ./..." --reviewer claude --rounds 3
```

Agent A (`--agent`) implements the change, and the test runs. Agent B (`--reviewer`) reviews the change. A fixes what
the test or the review found, meaning findings rated high or medium or not rated, for at most `--rounds N` fix rounds,
2 by default. A fix step starts from the change so far, applied to the snapshot first, so its diff is the whole
change. A pipeline passes when the tests pass, the change was reviewed and nothing serious is left open. A reviewer
whose reply has no readable list of findings is asked once more. Without a review the pipeline ends with "error: not
reviewed", and the change is kept. When the last fix round still leaves a finding or a failing test, it fails, and its
last change is shown.

The result is at most 2,000 characters. It lists each candidate or step with its verdict, size, risk and what it
used, then the diffs. The full diff is each job's `maison-patch.diff` artifact, never applied to your checkout.

Every candidate and step is an ordinary agent job, so budgets, daily caps and chain limits apply to each. A
pipeline that reaches a limit stops and says which. MCP clients use
`compete_fixes(task, test, path, agents?, count?, budget?)` and
`agent_pipeline(task, test, path, agent?, reviewer?, rounds?, budget?)`.

## Choosing an agent automatically

The agent `auto` works in `ask`, `review`, `patch` and `delegate`, and is the default for the two flows. Maison picks
the agent in this order:

1. the owner's preference for the mode, in `agents.prefer`, such as `{"review": ["claude"]}`;
2. the cost, in `agents.cost`, which is 1 for each agent by default;
3. the share of today's cap that is left;
4. the free job slots on the machines that offer it.

An agent whose cap is used up is skipped. A pipeline's reviewer is a different agent from the implementer when the
pool has one.

## Sessions in your own terminal

The dashboard's Sessions page lists the coding-agent sessions that people run in their own terminals on the
pool's machines, with Claude Code, Codex or Copilot CLI. For each session it shows:

- the agent, the machine, the project folder and the session id;
- when it started and when it was last active;
- its state: active, waiting for you, idle or finished;
- its last messages.

Follow opens a session and shows new messages as they come, read-only.

The sessions come from each machine's per-user helper, which reads the agents' own session files as that user. It
does so only when its user turns `agentSessions` on in `helper.json`, and only for the project folders listed there.
With none listed, nothing is shared. Full messages are read on request and never copied to the coordinator.

`maison helper hooks install` adds hooks to the user's Claude Code settings, which report a session's exact live
state. No key goes into them. `maison helper hooks remove` takes them out again. MCP clients use `list_sessions`.
The [helper page](helper.md) covers setting it up.

## Sessions from the dashboard

The dashboard's Sessions page (`/sessions`) starts Claude Code, Codex or Copilot CLI on a copy of a project on one of
the machines. That machine's user must have turned on "Start AI sessions from the dashboard" under Extras in setup. Say
what the agent should do, and choose the project and the agent. "Change the limits" sets how many turns, minutes or
dollars it may use.

When an agent wants to run a command or change a file, the page shows what, with Allow and Don't allow. No answer in
time counts as no. The dashboard has a line for each agent that waits for an answer.

A session's own page shows the conversation and takes your next message. It has these controls:

- Pause stops what the agent is doing, and it waits for your next message.
- End session stops it for good. Continue then starts a new session that knows what was said and has the changes so far.
- Changes lists the files it changed. Maison never puts them in your project: download them, and run `git apply` on
  that file there.

The page also lists the sessions people open on the machines that share them. Those are for reading. One that isn't open
any more can be continued on a copy. An open one is left alone; for Claude Code, use its Remote Control. Each agent that
can't start says why. A session that goes over its limits is stopped and says so.

While the coordinator runs without keys, a helper starts no agents, unless its user set
`agentStart.allowWithoutAuth: true` in their own `helper.json`. The page warns about such machines, and they are marked
"without keys" everywhere else they are listed.

MCP clients use these tools:

- `start_session`, which pushes the repository at `path`, or uses `machinePath` on the machine;
- `session_send`;
- `session_control`: read, approve, deny, interrupt, stop or diff;
- `list_sessions`, which lists these sessions too.

[SECURITY.md](../SECURITY.md#agent-sessions) says who may allow what an agent asks for.

## Known limits

These are the limits that matter when you plan a pool:

- Windows has no sandbox, so untrusted repositories and agent jobs don't run there.
- Sandboxed .NET tests need a Linux machine or a worker in WSL.
- GPUs aren't available inside the Linux sandbox.
- Claude Code keeps its sign-in in the keychain on macOS, which a config folder of its own can't use. So a macOS
  worker doesn't offer Claude Code for agent jobs; live sessions run it as the user and aren't affected.
- Copilot CLI keeps its sign-in in the system credential store, which a sandboxed run can't reach. It is offered
  only where its token is in its own config, with its `storeTokenPlaintext` setting.
- A Windows worker that runs as a service (LocalSystem) offers agents only under a dedicated Windows account that
  is signed in to them, set up in the owner's session.
