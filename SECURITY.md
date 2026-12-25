# Security

This page is for anyone who runs a Maison pool or finds a security problem in it. It says how to report a
vulnerability and what Maison protects. It also says what Maison leaves to you. The page on
[keys, sign-in and HTTPS](docs/access.md) covers setting up keys step by step. The
[threat model](docs/threat-model.md) says who is trusted with what, with the known limits.

## Reporting a vulnerability

Please report it privately, not in a public issue. On GitHub, use **Report a vulnerability** on the repository's
Security tab, which is GitHub's private vulnerability reporting. Say what is affected, how to reproduce it and what
it lets someone do. A fix is released as soon as it is ready.

## Supported versions

Maison is released from its main branch, and only the latest release gets fixes. A fix ships as a new release, not
as a patch to an older one. A package install updates by installing the newer package. See
[updating](docs/updating.md).
[Compatibility](docs/compatibility.md) says how versions stay compatible, and how long jobs, logs and files are kept.

## Keys and scopes

A new install requires a key on every request: `Authorization: Bearer mk_...`, or a dashboard sign-in. A key has
scopes: `owner` (everything), `settings`, `submit`, `read`, `models`, `worker` and `helper`. An MCP client sees the
tools its key's scopes allow, the same over HTTP (`/mcp`) and over stdio (`maison mcp`). Keys are stored hashed. A
revoked key stops working within seconds, also on requests that are waiting.

Every pool also has two shared tokens in `coordinator.json`. `clientToken` acts as an owner key, and the `maison`
command on that machine uses it. `enrollmentToken` acts as a worker key. With `"legacyTokens": false` neither is
accepted; switching a pool from before keys sets that. Tokens and keys live in `coordinator.json` and each machine's
`worker.json`, which only their owner can read. Maison prints a key once, when it is created, and a token only when
you ask with `maison coordinator print-token`.

## Machines

Some pools run without keys, and a pool being switched to keys has a grace window. In both cases, making keys and join
codes and letting machines in work only on the coordinator's own machine, or with the owner's key. A helper believes
"keys are required" only over HTTPS, from the coordinator whose key it pinned. Over plain HTTP, a helper starts no
agents and runs no programs sent with a job.

A worker's key (`worker` scope) serves one worker, and a helper's key (`helper`) one helper on one machine. A key
issued by a join code or a pairing names its machine. Any other key is bound to the first machine it connects as.
Another key, or the shared enrollment token, can't connect in a keyed machine's place. So it can't take that
machine's jobs or the secrets bound to it.

Only the worker that ran a job uploads its artifacts or asks its machine's helper for a screenshot. A worker id is a
plain name of letters, digits and `. _ - @`. Renaming a worker after it joined means joining again.

## Agent sessions

An agent session is started from the dashboard, with `maison agent`, or with an AI client's `start_session`. It
belongs to the key that started it: only that key or the owner sends to it, stops it or reads its change. What is said
in a session is for the owner, `settings` keys and the key that started it. Other keys see only that it is there.

Allowing what an agent asks for needs the owner's key, on the dashboard's live page or from an owner's client. The
client that started the session can't allow it: the agent's output reaches that client, and could ask it to say yes.
Any key that may act on a session may deny.

Continuing a person's own session, one they started in their agent, needs `settings`, like reading it. A client
whose profile runs everything sandboxed, or leaves agents out, can't start a session, because agent sessions run on a
person's machine, as that person.

## Downloads

`maison artifacts`, `maison run --out`, plugin outputs and the MCP tool `fetch_artifacts` unpack a job's files, which
the repository and the worker chose. They follow these rules:

- They never write into version control or agent, editor or CI configuration, at any depth: `.git`, `.claude`,
  `.codex`, `.cursor`, `.vscode`, `.github`, `.circleci`, `.maison`, `.mcp.json` and the like.
- They never write outside the folder: no `..`, no absolute names, and no path through a link already in it.
- They never write over a file that is already there, unless you add `--force`, or `force` in MCP.

Files that break a rule are skipped and listed, the rest still arrive, and the command exits 2. The MCP tool
unpacks into a new `artifacts-<id>` folder unless told where. What the CLI prints has terminal control sequences
removed. `maison logs --raw` keeps them, for writing to a file.

## Settings

The dashboard's Settings page and `/api/settings` change `coordinator.json` and each machine's `worker.json`. They
need the `settings` scope or an owner sign-in. Every change is checked against the file's schema, recorded with who
made it and the old value, and can be undone.

The settings that protect the coordinator are `requireAuth`, `tls`, `allowedHosts`, `allowedOrigins`, `plainHttp`,
`legacyTokens` and `graceUntil`. The page shows them, but they change only by editing the file on the coordinator's
machine. Tokens are never shown, and endpoint API keys show as `(set)`. [Settings](docs/settings.md) covers the page.

## Profiles

A profile (`profiles` in `coordinator.json`) narrows what one client gets: its tools, its models, its jobs' default
needs and a timeout cap. A client gets a profile from its key (`maison keys create NAME --scopes S --profile P`),
from the address it uses (`/mcp/p/<name>`, `/v1/p/<name>/...`), or from its MCP client name (`clientProfiles`).

Profiles only take away. A client gets what every profile that applies allows, and never more than its key. An
address or a client name is a convenience and no proof of identity: with keys on, the key decides.

A profile that lists tools holds on every route, MCP and the others alike. Each of the dashboard's and the CLI's
requests stands for a tool, such as reading jobs, submitting, workers or sessions. Requests that stand for no tool,
such as settings, keys and schedules, are out of the profile's reach. A profile can narrow jobs, with a sandbox,
needs or a timeout. Its client then can't write a schedule or run one now, or run again a job that ran outside the
profile.

## Secrets

A named secret is a value such as an npm token or a signing password. The owner stores it on the Settings page,
under Jobs, or with `maison secrets set`:

```bash
maison secrets set NPM_TOKEN - --repos my-app --keys ci < token.txt
maison secrets set SIGNING_PASSWORD password.txt --plugins release --workers mac-mini
```

A secret is bound to repositories, plugins or both, and optionally to machines. A repository's own plugin is written
as `repository/plugin`. Since whoever sends a job also says which repository it is for, the binding alone protects
nothing. So a secret also lists the keys whose jobs may use it, beside the owner's. Secrets are kept in `secrets.json`
beside `coordinator.json`, which only its owner can read, and not in the database or its backups.

Secrets are write-only. No API, page or command returns a value. Lists show names, bindings and who set them.

A job gets a secret only when it names it, the secret is bound to the job's repository or plugin, and the key that
sent the job is the owner's or one the secret lists. A job names a secret with `maison run --secret NAME`, the MCP
`run` tool's `secrets`, or `requirements.secrets`. Any other job that names it is refused when it is submitted, with
the reason.

A job outside the sandbox can read what its machine's user can read, someone else's running job included. So the list
of keys fully holds only against a key whose [profile](#profiles) has `"sandbox": true`. For the others, bind the secret
to a machine that they can't use. The work folder and the sandbox's package cache of a job with secrets are used only by
jobs with the same secrets.

A secret bound to machines goes only to those machines. It also goes only to machines whose Maison redacts secrets:
older ones never get a job that names a secret.

A secret is delivered with the job and not stored with it. The coordinator adds the value to the job message when it
sends the job to its machine, and the database keeps only the name. The job sees the secret as an environment
variable of that name. Names that would change how the job runs, such as `PATH`, `HOME`, `NODE_OPTIONS`,
`LD_PRELOAD` and `MAISON_*`, are refused.

The machine redacts the value from what comes back, replacing every occurrence with `[secret]` in these places:

- the job's output, also when the value is split between two writes;
- the job's result: errors, test failures and notes;
- the text files it uploads as artifacts.

A binary artifact that contains a value is not uploaded. The coordinator checks each log line again as it arrives.
The dashboard, `maison logs`, MCP results and AI failure summaries are built from these, so they never see the
value.

Adding, changing or removing a secret is recorded in the settings history with who did it. The history records
bindings, never values, and can't undo a change to a secret.

These are the limits of secrets:

- A job can do anything with a secret it receives, including send it somewhere over the network, or write it in an
  encoded form, such as base64 or reversed, that redaction can't recognise. Bind secrets only to repositories,
  plugins and machines you trust.
- Values shorter than 4 characters are refused, because they couldn't be told apart in output.

## Schedules

A schedule runs a job later, unattended, so adding, changing or removing one needs the `settings` scope. Reading
schedules needs `read`. Running one now (`POST /api/schedules/NAME/run`) or calling its webhook
(`POST /api/schedules/NAME/hook`) needs `submit`. Every route goes through the same key check as the rest of the
API. [Schedules](docs/schedules.md) covers how to set them up.

A schedule fetches code only from trusted repositories, and only the owner adds or changes one that does, because the
coordinator fetches it as its own user. A schedule on a remote branch (`source.url`) is polled, or
checked when its webhook is called. It is accepted only when its repository is in `sandbox.trustedRepos`, and is
checked again before each fetch, so taking a repository off that list stops its schedules. A schedule on a
repository's latest push runs only what someone with a submit key pushed.

The fetch credential stays on the coordinator. A private remote's token is a secret from the secret store, bound to
that repository. The coordinator sends it to git as an `Authorization` header in git's environment, never on a
command line or in the URL, and replaces it with `[secret]` in any error. Workers never receive it: the coordinator
fetches the branch, and the job runs on that snapshot like any pushed one.

The webhook needs a key and is not a public endpoint. Whatever calls it sends a key with the `submit` scope as
`Authorization: Bearer ...`. Services on the internet, such as GitHub and GitLab, can call it only if the coordinator
is reachable from there, which a home pool usually isn't. Polling (`--poll`) needs nothing reachable.

A schedule runs builds, tests and plugins. Agent jobs are refused.

## Jobs

Jobs run as the worker's user. A job's environment is built from an allowlist,
`jobEnv.pass`, and Maison's own variables are never passed. A job's `env` can't set variables that load code into
the shell or sandbox that starts it, such as `LD_*`, `DYLD_*`, `BASH_ENV`, `ENV` and `MAISON_*`: they are refused
when the job is submitted.

A job's own git address (`gitUrl` in the API and MCP) must be a public `https://` one. The worker fetches it without any
of its user's sign-ins, so a job can't name a private project or a folder on the machine. The `maison` command sends
your project itself and doesn't use this.

A trusted repository (`sandbox.trustedRepos`) is pinned to its first commit, read from the coordinator's own copy,
so naming a push after it isn't enough to leave the sandbox. List it as `name@<commit>` to pin it from the start.
Who may trust one: any key with the `settings` scope, which approves plugins too. The same keys can turn the
sandbox for untrusted repositories, `sandbox.untrustedRepos`, on or off. It's off by default.

Plugins that a repository brings run only once a key with the `settings` scope approves them by content hash. A
changed plugin asks again. Files the hash leaves out, such as `node_modules` and `__pycache__`, are never sent with a
plugin. Of the input files' folder, hidden files such as `.env` aren't sent unless you name them, and the command says
what it left out.

A sandboxed job writes only its own folders and reaches only its package registries. Sandboxed jobs run on macOS and
Linux. The home folder is allow-only, and so are Maison's data and work folders wherever they are. The job reads its
checkout, its own folder and its repository's mirror, never the database, the logs, other jobs or other repositories.
Input files are read-only to it, because other jobs read the same copy. On Linux, the machine's services that listen on
a socket file, such as LXD, are hidden, if they run when the step starts.
On macOS it also can't signal the user's other programs, read the clipboard, send Apple events or have macOS open an
app. [Job isolation](docs/sandbox.md) has the details.

What a job or a repository leaves is read in one way: only regular files that are still inside the job's folder when
they are opened. So a link to a private file isn't followed, also when a program the job left running swaps it in while
the results are packed. The worker removes secrets from a copy of what it sends, never from the job's files.
