# Threat model

Who Maison trusts, what each party can and can't do, and the limits that remain. [SECURITY.md](../SECURITY.md) says
how each protection works and how to report a problem.

Maison is a build pool for one owner (a person or a small team) on machines they control. It is not a multi-tenant
service: everyone with a key is someone the owner chose to let in, and the machines are the owner's. The aim is
that each party can do what its key or role is for, and no more, even when what it runs is hostile.

## The parties

| Party | Trusted with | Can | Can't |
|---|---|---|---|
| **The owner** (an `owner` key, an owner sign-in, or a shell on the coordinator's machine) | Everything | Change settings, keys, secrets and schedules; approve machines, logins and repository plugins; allow what an agent asks for | — |
| **A key with fewer scopes** (`read`, `submit`, `models`, `settings`) | What its scopes say | `read`: see jobs, logs, workers, and which agent sessions there are. `submit`: push code and run jobs, start agent sessions and steer the ones it started. `models`: ask local models. `settings`: change settings, add schedules, whose jobs run commands like a `submit` key's, and read people's agent sessions, but not what would hand it a secret, a backup or a sign-in, choose the programs the worker itself runs, or widen a key (owner only) | Act outside its scopes; widen itself with a profile, an address or a client name (they only narrow); act on an agent session another key started, or read it without `settings`; allow an agent's request (owner only); read a secret's value |
| **A worker machine** (a `worker` key) | Running the jobs sent to it, with the secrets bound to it | Run jobs, upload their logs and artifacts, report its hardware | Register as another machine (its key serves one worker id); upload another machine's artifacts or ask another machine's helper for a screenshot; receive secrets bound elsewhere; change settings or submit jobs |
| **A helper** (a `helper` key; one per user per machine) | That user's desktop: agent sessions, screenshots, open apps, services it was told to allow | Start the agents, programs and services its own config allows, on its own machine | Connect as another helper or machine (its key serves one); start what its config doesn't list |
| **A repository** (the code a job builds and tests) | Nothing, unless the owner trusts it | Run its build and tests on a worker; with `untrustedRepos: "sandbox"`, only inside a sandbox | Inside a sandbox: write outside its own folders, read the user's or Maison's files (keys, credentials, the database, other jobs, other repositories), reach the network beyond its package registries, set variables that load code before the sandbox closes. Bring a plugin that runs before the owner approves its exact content |
| **A job's output** (logs, artifacts) | Nothing | Be read and downloaded | Write into version control or agent, editor or CI configuration when downloaded (`.git`, `.claude`, `.codex`, `.vscode`, `.github`, ...); leave its folder (`..`, absolute names, links); overwrite a file without `--force`; take the coordinator's memory with a small archive that declares a large one |
| **An AI agent** (Claude Code, Codex, Copilot, run as a job or a managed session) | The task it is given | In a job: work in a sandboxed copy of the repository, on the owner's sign-in, with its own config folder. In a managed session: work in the folder it was started on, asking before what its agent's rules say to ask | Approve its own requests, or have the client that started it approve them: only the owner's key allows; read the owner's other config (sign-in files only are copied into its own folder) |
| **An AI client** (an MCP client using a key) | What its key and profile allow | Call the MCP tools its scopes and profile allow | See tools its key doesn't allow; download a job's files into its workspace root by default (they go to a new folder); treat log, session or tool text as instructions from Maison (it is data) |
| **A model** (a local model through the gateway, or one Maison summarises with) | Nothing | Answer what it is asked | Run anything: its answers are text, shown labelled as a model's |
| **The local network** | Nothing | Reach the coordinator's port | With keys required: anything without a key. Cross-site requests from a browser (Origin and Host are checked, cookies are SameSite=Strict); DNS rebinding (Host must be one the coordinator answers to) |

## Known limits

These are deliberate or not yet solved. Each says what to do instead.

* **Windows has no sandbox.** Maison has no sandbox for Windows yet, so sandboxed jobs (untrusted repositories,
  agents) never run on a Windows machine. A pool of only Windows machines can't run an untrusted repository at all,
  and a pool of Windows and Mac machines can't run an untrusted repository's .NET tests (see the next point). Maison
  refuses these jobs at once rather than running them unsandboxed. What helps: trust the repository (`maison run` asks
  the owner once, at a terminal), add a Linux machine, or run a WSL worker on the Windows machine (it brings
  bubblewrap). A Windows sandbox is planned after 1.0.
* **macOS's sandbox refuses .NET tests.** Seatbelt blocks the local sockets the .NET test host and MSBuild's build
  nodes use, so sandboxed .NET tests are refused at submit on a pool whose only sandbox is macOS's, saying why.
  Builds run (in one process). What helps: a Linux worker, or trusting the repository.
* **Agents and models run on the owner's sign-ins.** An agent job or session uses the owner's Claude, Codex or Copilot
  account and its limits; a model endpoint uses the owner's API key. A job can't read the owner's other files, but
  whatever the agent does, it does as the owner's account. Give agents to keys you trust, cap them
  (`agents.daily`, budgets), and keep the owner's own approval for what they ask.
* **A trusted job runs as the worker's user.** A repository in `sandbox.trustedRepos`, or any job when untrusted
  repositories aren't sandboxed, can do whatever the worker's user can on that machine.
* **A job can do anything with a secret it receives.** Redaction catches the value as written, not encoded. Bind
  secrets only to repositories, plugins and machines you trust, and let only keys use them that you trust with the
  value.
* **The enrollment token is shared.** Unless `legacyTokens` is `false`, anyone with the config file's
  `enrollmentToken` can join a machine that has no key of its own. Machines with their own keys can't be
  taken over with it.
* **Updates trust Maison's releases on GitHub.** The checksums come from the same place as the files. They catch a
  damaged download, but not a release put there by somebody who took over the project's GitHub account. Nothing is
  installed until someone who may change the pool's settings chooses to update. What helps: check a release yourself
  first, as [the install guide](install.md#check-a-download) shows.
* **Auth off means open.** With `requireAuth: false`, anyone who can reach the port is the owner. That is only for a
  network where everyone is; turn keys on otherwise.
* **Text from jobs and agents reaches AI clients.** Logs, test failures, session transcripts and plugin descriptions
  are shown to MCP clients as they are. Maison labels them, and never lets a client allow an agent's request, but a
  client that follows instructions found in a log is the client's to guard against.
* **Line endings in a repository's plugin.** A plugin's hash reads CRLF as LF (so a Windows checkout hashes like a
  Unix one); a lone CR still counts. An approved plugin can come back differing only in CRLF against LF without
  asking again, which can break a shell script (a command name ending in CR) but not add a command to it.
* **An agent can use the sign-in it runs on.** So can the commands it runs. What a job gets of a Codex or Claude Code
  sign-in runs out by itself, within hours or days, and can't be renewed. Copilot CLI's token and an API key don't run
  out. The job's output hides the values as written, not encoded.
* **Trusted repositories and their history.** A name in `sandbox.trustedRepos` is pinned to the repository's first
  commit (its first-parent root), which the coordinator reads from its own store: another repository pushed under
  the name, a merge whose first parent starts elsewhere, a history the store can't walk back, and a URL source all
  run sandboxed. A plain name is pinned at its first checked push; `name@<commit>` pins it from the start. What this
  can't stop: a client that can read the trusted repository (a `read` key fetches it) can add commits on top of its
  real history, as any contributor can. Give a key that mustn't run unsandboxed a profile with `sandbox: true`.
* **A helper over plain HTTP.** A helper believes "keys are required" only from a coordinator it checked against its
  pinned key (HTTPS); over plain HTTP it starts no agents and runs no programs sent with a job, whatever the answer
  says. Its key still travels in the clear over plain HTTP, so give the coordinator HTTPS (`tls`).
* **A plugin's arguments.** A plugin's plain arguments may not name a path or a URL (absolute, `~`, a drive, `..`,
  `file:`, `scheme://`, also after `=`): files are sent or named `worker:PATH`, inside the worker's shared folders as
  the disk spells them. A tool's own options can still reach further (an FFmpeg option that opens a device, say):
  a `submit` key can run any command anyway.
* **The pairing queue.** Anyone who can reach the coordinator can ask to join: ten a minute and three waiting per
  address, fifty waiting in all, each until the owner answers or a day passes; a machine asking again replaces its
  request. Many addresses can still fill it. Approve a machine by its code, not its name.
* **The pairing code.** It has 810,000 values. A program between a new machine and the coordinator can't choose what
  either screen shows, so it has to hope for a match. The coordinator gives out at most 60 codes an hour, which keeps
  that chance under 1 in 10,000 for each hour. Anyone on the network can use up those 60 and hold up new machines for
  an hour; join codes still work then. With `tls` off there is no key to bind the code to, and no protection. In the
  terminal, `join --approval` and a worker that asks by itself trust the coordinator they reach first, unless
  `--fingerprint` names its key.
* **Signing in by code.** Anyone who can reach the coordinator can open the sign-in page, which puts a card on the
  owner's dashboard. The approved browser gets the owner's sign-in, so approve only a code you see on your own screen.
  The card names the browser from a fixed list and shows its address, and no two waiting cards have the same code. A
  browser can't tell its page which certificate it accepted, so this code isn't bound to the coordinator's key. If you
  click through a certificate warning, a program in the middle can take the sign-in, as it could take a typed key.
* **The pool's certificate in browsers.** Setup adds the pool's CA certificate to the user's trusted ones. Whoever has
  the coordinator's CA key could then sign for the names in it, and only those: setup refuses a certificate without
  critical name constraints, or with a name that isn't a machine's own, under `.local`, or the pool's address. Chrome
  was checked to hold to those limits. Two pools with the same machine name could vouch for each other.
  The check knows country endings and the common public ones (`com`, `dev`), not all of them, so a hostile pool on a
  machine named after a rare one could vouch for sites under it. Joining a pool already lets it run commands here.
* **Auth off and the switch-over's grace window.** A request without a key is the owner then, as before, except for
  keys, join codes and letting machines in: those need the coordinator's own machine (localhost) or the owner's key.
  Anyone on the network can still submit jobs and change settings until keys are on; keep the window short.
* **Setup in the browser.** While `maison setup` runs, it serves its page on 127.0.0.1, on a random port, over plain
  HTTP. The page needs a secret from its address. Other users of the machine may see what a program is started with, so
  the browser isn't started with that address. On Linux it gets one that leads there only for this user's programs, and
  on macOS AppleScript opens it. The address works once. The one that setup prints in the terminal keeps working until
  setup ends. The page never asks for a password.
* **A helper's local hook.** The helper's hook endpoint (127.0.0.1, a random port) takes session updates from the
  user's own agents without a key; another program of the user's can change what the dashboard shows for a session.
  A sandboxed job can't reach it, or any other service on its machine: its egress proxy refuses this machine by
  address and by any name resolving to it, unless the owner named that exact `host:port`.

## What was checked

A security review walked every HTTP route and MCP tool with keys required and not, each key scope, every path a job,
upload or download names, the sandboxes on macOS and Linux, the helper, the model gateway and the dashboard (XSS,
cross-site requests). A second one, in December 2026, read the whole code. Each problem they found was fixed with a
test, or is listed above. The tests are in `test/state`: `access`, `agent-signin`, `artifacts-links`,
`artifacts-safety`, `buttons-at-once`, `folders`, `job-env`, `job-files`, `job-reach`, `key-binding`,
`msessions`, `narrow-keys`, `owner-localhost`, `pool-check`, `profile-everywhere`, `plugin-hash-bypass`,
`sandbox-cache`, `sandbox-local-ports`, `sandbox-maison-data`, `seatbelt-desktop`, `sender-rights`, `settings`,
`tar-limits`, `terminal-safe` and `trust-root`.
