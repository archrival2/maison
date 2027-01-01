# Keys, sign-in and HTTPS

This page is for the owner of a Maison pool. After reading it you can give each person, machine and coding agent a
key of its own and sign in to the dashboard. You can also check that every machine reaches the right coordinator
over HTTPS.

## What a new install does

A new coordinator requires a key on every request and serves HTTPS. Its `coordinator.json` gets
`"requireAuth": true` and `"tls": "auto"`. Nobody copies a key by hand: the owner signs in once with a setup link,
then approves machines and logins on the dashboard's Access page, or hands out join codes.

A `coordinator.json` written before keys existed keeps what it says. A file with no `requireAuth` runs without keys,
and a file with no `tls` serves plain HTTP. With auth off, anything on the network can use the API and the MCP
endpoint, and can register as a worker. Jobs run any command as the worker's user, so a pool without keys belongs
on a network you trust, with port 7878 closed to everything outside it. To move such a pool to keys, see
[switching an existing pool to keys](#switching-an-existing-pool-to-keys).

## Keys and scopes

A key looks like `mk_...` and carries one or more scopes. The scopes are:

- `owner`: everything, including keys, join codes and approvals;
- `settings`: the settings page and API, secrets, what is said in agent sessions, and re-measuring or forgetting
  workers. These changes need `owner`:
  - a schedule that uses a secret, and where a stored secret may be used;
  - the backups' folder and passphrase;
  - `publicUrl`, `gitRepos`, `definitions`, `profiles` and `clientProfiles` in `coordinator.json`;
  - `probes` and `tools` in a `worker.json`, because the worker runs the programs they name;
- `submit`: running jobs and plugins, pushing, cancelling;
- `read`: status, jobs, logs and artifacts, and which agent sessions there are, without what is said in them;
- `models`: the `/v1` gateway and the model tools only, and it can never run a job;
- `worker`: a worker's connection, the code and inputs of its jobs, and artifact uploads;
- `helper`: one per-user helper, which a helper gets when it pairs (see [the helper](helper.md)).

The coordinator stores keys hashed, so a new key is shown once and a lost key can't be shown again. Revoke it and
make another.

On the coordinator's own machine, make and manage keys without a key:

```bash
maison coordinator key create laptop --scopes owner
maison coordinator key list
maison coordinator key revoke laptop
```

From any other machine, the same needs a CLI with an owner key:

```bash
maison keys create ci --scopes submit,read
maison keys create gateway --scopes models --profile codex
maison keys list
maison keys revoke ci
```

A new key is printed alone on standard output, so it can go straight to where it is used. For example, this saves a
new key in this machine's CLI:

```bash
maison keys create desk --scopes submit,read \
  | maison config --url https://mac-mini:7878 --token-file -
```

An MCP client sees only the tools its key allows. A `models` key sees `list_models`, `ask_local_model` and
`get_answer`. A [profile](settings.md#profiles) can narrow a key further.

## One key per machine

A `worker` key serves one worker, and a helper's key one helper. A key from a join code or a pairing names its
machine. A key from `keys create` belongs to the first worker that connects with it. `maison keys list` shows which
worker each key is for.

This has three results:

- Renaming a worker needs a new key. Its old key still belongs to the old name, so the worker is refused with "this
  key belongs to worker OLD; it can't connect as NEW". The connection closes with code 4005, and the line is in the
  worker's log and the coordinator's. Give the worker a new key with `maison keys create NAME --scopes worker` or a
  join code. Then revoke the old key with `maison keys revoke` and remove the old name with
  `maison worker forget OLD`.
- Two machines can't share a key: the second one is refused the same way. A worker in WSL next to a Windows worker,
  or a second checkout on the same machine, is another worker with its own key.
- A worker that has its own key can't be replaced by another key or by the shared enrollment token. The coordinator
  answers "worker X has a key of its own; this key can't take its place". Use that worker's key, or another name.

An owner key can register as any worker, because the owner owns every machine. So can any client of a pool that
runs without keys.

## Requests that come without a key

The owner-only routes are keys, join codes and approvals. Sometimes a request to them comes without a key: when the pool
runs without keys, or during the switch-over's grace window. The coordinator then answers it only when it comes from the
coordinator's own machine (localhost). From another machine, `maison keys` and `maison worker join-code` get HTTP 403
unless the CLI has an owner key, saved with `maison config --token-file`.

## Every route checks a key

The server has one route table, `ROUTES` in `packages/coordinator/src/server.ts`. A request that matches no entry
is answered 404 before any handler runs, so a new endpoint can't skip the key check. These routes need no key:

- the dashboard's pages and static files, which hold no data;
- `/healthz`;
- the sign-in endpoint.

The git repositories that a coordinator serves under `/git/` need a `worker` or `read` key.

## Revoking a key

A revoked key stops working at once for new requests, waiting requests, dashboard sessions and worker connections.
When the key is revoked from another process with `maison coordinator key revoke`, the coordinator notices within 2
seconds.

## The first run

When the coordinator has no owner yet, it writes a one-time setup link to `<data>/config/setup-link.txt`, which only
its own account can read. The link is valid for 30 minutes. Whoever opens it becomes the owner: the coordinator makes
an owner key, which never leaves the coordinator, and signs that browser in. In the browser, `maison setup` opens that
link for you when you choose "Open the dashboard".

If the owner can't sign in any more, run this on the coordinator's machine:

```bash
maison coordinator reset-owner
```

It ends the owner's dashboard sessions and writes a new setup link.

## Signing in to the dashboard

Open the dashboard's address in the new browser. It shows a code of four characters. The dashboard asks about that
browser, in any browser that is signed in as the owner: choose "Approve" there if it shows the same code. The new
browser then gets the sign-in of whoever approved it, so it can do everything they can. A code works for 10 minutes.

When no browser is signed in, run `maison setup` on the machine that runs the pool, and choose "Open the dashboard".
Two more ways work without another browser:

- choose "Use a key instead" and paste a key;
- open the one-time link that `maison dashboard link` prints. It works once, within 5 minutes, and signs the browser
  in with that CLI's key. The secret is in the link's `#fragment`, so it never reaches a server log.

On a machine that joined the pool, "Open the dashboard" in `maison setup` signs the browser in with that machine's key,
which can run jobs and read results. To approve machines or change settings from there, choose "Sign in as the owner"
at the top of the dashboard, and approve the code in a browser that is signed in as the owner.

"Open dashboard" in the icon's menu does the same. A browser that is already signed in as the owner stays signed in as
the owner.

However it signed in, the browser holds an HttpOnly, SameSite=Strict cookie with the key's scopes. Scripts on the page
can't read it and other sites can't send it. It lasts 30 days, which "Stay signed in for" in Settings
(`sessionHours` in `coordinator.json`) changes. The [browser protection](#browser-protection) checks still apply to
every request.

The Access page lists the signed-in browsers, with where each is and when it was last used. "Sign out" ends one at
once, such as a lost laptop's. Revoking a key signs out every browser that has its sign-in. For the owner's browsers,
`maison coordinator reset-owner` does that.

## The Access page

The Access page (`/access`, owner only) is the Access part of the dashboard's [settings page](settings.md). It lists:

- the command lines waiting for approval, each with a choice of what it may do;
- the keys of apps, command lines and machines, each removed with a second click;
- the signed-in browsers, each with "Sign out";
- the join codes that still work.

"Create a key" there makes a key for anything else, and shows it once. The page also shows the pool's fingerprint, which
is the coordinator's key pin, to compare with what a new machine sees.

## Join codes

A join code adds a machine without anyone at the dashboard, which suits unattended installs. Make one with "Create a
code" on the Access page, or from a CLI with an owner key:

```bash
maison worker join-code                          # one use, valid for 60 minutes
maison worker join-code --uses 5 --expires 1440  # five machines, within a day
```

On the new machine, join and install the service in one step:

```bash
maison setup join --url https://mac-mini:7878 --code 4KQ7-PX2M
```

`maison worker init --url URL --join CODE` writes the worker's config without installing the service. Either way,
the new machine gets a `worker` key of its own. A used-up, expired or revoked code does nothing. The coordinator
stores codes hashed and shows each one once.

## Pairing

A machine that joins from `maison setup`, and a worker that connects without a valid key, asks to join. The request
appears at the top of the owner's dashboard and on the Access page, with the machine's name, OS, address and a code of
four characters. Setup shows the same code, and a worker or helper writes it to its log. Approve the machine if the
codes match. It then gets a `worker` key of its own. A machine that asked from setup in the browser also gets a key with
`submit` and `read` for its user, saved in `cli.json`.

The code comes from three things: the coordinator's key as the new machine sees it, a secret of the machine's, and a
number the coordinator picks. The machine commits to its secret before it learns that number. A program that sits
between the two shows another code. Setup in the browser also asks the person at the new machine whether the dashboard
showed the code, since a program posing as the coordinator could approve the machine itself.

Approving a machine whose name is in the pool already gives it that place: when it picks up its key, the earlier key is
revoked. The request says when that is the case.

To turn pairing off on a machine, set `"pairing": false` in its `worker.json`.

## Signing in a CLI

Setup connects a computer that only sends jobs: on the "Join this pool" page, turn off "Run jobs on this computer". The
computer gets a key for its user and no worker. [Install Maison](install.md#a-computer-that-only-sends-jobs) has the
steps.

In a terminal, `maison login` does the same:

```bash
maison login                               # finds the coordinator on this network
maison login --url https://mac-mini:7878   # a coordinator at a fixed address
```

It shows a code and the Access page's address. The owner checks that the page shows the same code, approves it there
and picks the scopes the key gets. The code depends on the coordinator's certificate, so a program in between shows
another one. When the pool was set up anew, add `--fingerprint` with the fingerprint that the Access page shows.
The CLI saves the key and the address in `cli.json` and never prints the key. `--name NAME` sets what the key is
called on the Access page; the default is the computer's name.

## Connecting a coding agent

`maison setup AGENT` points that agent at `maison mcp`. AGENT is `claude`, `codex`, `copilot`, `grok`, `antigravity`,
`qwen`, `kimi` or `opencode`. `maison mcp` is Maison's MCP server over standard input and output, and it uses the key
`maison login` saved. No key goes into any agent's config. Each agent's config is changed this way:

- Claude Code: with `claude mcp add-json`, or in `~/.claude.json` when there is no `claude` command;
- the Claude app's chats: `claude_desktop_config.json` in the app's own folder;
- Codex: `~/.codex/config.toml`;
- GitHub Copilot, the app and the CLI: `~/.copilot/mcp-config.json`;
- Grok Build, the app (Cursor until November 2026) and the command: `~/.cursor/mcp.json`;
- Antigravity: `~/.gemini/config/mcp_config.json`;
- Qwen Code: `~/.qwen/settings.json`;
- Kimi Code: `~/.kimi-code/mcp.json`;
- opencode: `~/.config/opencode/opencode.json`.

Setup keeps the old file as `FILE.bak`. The [MCP page](mcp.md) covers the tools.

## Abuse limits

The coordinator limits the requests that anyone can make before they have a key:

- join, pairing, login, setup and sign-in requests: 10 a minute from one address, with 30 polls a minute (120 for
  sign-in pages) and 20 sign-ins by key or link; beyond that the answer is HTTP 429;
- at most 50 machines, 50 logins and 50 browsers waiting for approval at once, 3 of each from one address;
- 60 pairing and login requests an hour from all addresses together;
- a pairing request expires after 24 hours, a login or sign-in after 10 minutes, and
  a sign-in whose page was closed after 2 minutes.

Waiting requests are kept in memory. A coordinator restart drops them, and the worker or CLI asks again.

## HTTPS and key pinning

`tls` in `coordinator.json` takes one of three values:

- `"auto"`, the default for new installs: the coordinator makes and renews its own certificates;
- `"off"`: plain HTTP, for a network you trust, and what a config from before HTTPS keeps;
- `{ "cert": FILE, "key": FILE }`: your own certificate and its private key, as PEM files.

HTTPS and plain HTTP share the coordinator's port. Plain HTTP gets only `/healthz` and `/api/ca`. Dashboard pages
redirect to https, and every other request is told the https address. During a switch-over's grace window, plain
HTTP still works.

With `"auto"`, the coordinator has one CA key, kept in `<data>/config/tls` with mode 600. The CA certificate is
name-constrained to the coordinator's own names and addresses, so trusting it in a browser vouches for nothing else.
The server certificate lasts 90 days. The coordinator checks at start and every 6 hours, and reissues both
certificates with the same keys when the machine's names or addresses change or expiry is near. Nothing needs to be
paired again.

Workers and CLIs pin the coordinator. When a machine joins, is approved or logs in, it keeps the SHA-256 of the CA's
public key. This is the key pin, which the Access page, `/healthz` and the coordinator's mDNS announcement show. The
pin is saved as `coordinatorPin` and `coordinatorCa` in `worker.json` or `cli.json`, and as `coordinator-ca.pem`
beside `worker.json` for git. A worker or CLI refuses a coordinator that presents another key. A certificate
reissued with the same key matches the pin and is kept. A worker or CLI given an `https://` address and no pin keeps
the first key it sees, which is called trust on first use.

## The /v1 proxy

`maison proxy` lets OpenAI-compatible apps reach the coordinator's `/v1` gateway without trusting its certificate
or holding a key:

```bash
maison proxy               # listens on 127.0.0.1:11435
maison proxy --port 11500
```

Point the app at `http://127.0.0.1:11435/v1` with any API key. The proxy forwards each request over the pinned
connection with this machine's key, which needs the `models` scope. It answers local names only and refuses
requests from browsers. Any program and any user of this computer can ask models through it while it runs, but reach
nothing else of the pool. The [models page](models.md) covers the gateway.

## Browsers and the certificate

A browser doesn't know the coordinator's CA, and warns until it does. `maison setup` adds the CA
certificate to the ones your user's browsers trust, on every machine you set up. Nothing needs admin rights:

| System | Where the certificate goes | What you are asked |
|---|---|---|
| macOS | your login keychain, for websites only | your Mac password or Touch ID, in the Mac's own window |
| Windows | your user's Trusted Root Certification Authorities | Yes or No, in Windows' own window |
| Linux | Chrome's and Firefox's own databases | nothing. It takes `certutil`, which setup offers to install |

If you said no, setup's last page has a button for it, and so does `maison setup` when you run it again. In a terminal,
use:

```bash
maison setup trust --browsers
```

A browser that was open may warn until you close it and open it again. `maison setup uninstall` takes the certificate
out with the last Maison service on the machine.

The certificate can vouch only for the pool's own names and addresses. Setup checks its limits before it adds one; the
[threat model](threat-model.md) says what that check covers. Open the dashboard by the machine's name, as setup's
links do: that keeps working when the machine gets another address, while its bare address then warns.

On a machine or phone without Maison, accept the browser's warning, or add the certificate yourself. It is
`<data>/config/tls/ca.crt` on the coordinator. You can also give the coordinator your own certificate with
`tls: { "cert": FILE, "key": FILE }`.

## Browser protection

Whether keys are on or off, the coordinator refuses requests that a web page could make. It refuses:

- a request with an `Origin` header from another site;
- a `Host` that isn't an IP address, `localhost`, a `*.local` name or this machine's name, which stops DNS
  rebinding;
- a request body that isn't `application/json`, or `application/octet-stream` for uploads.

If clients reach the coordinator under another name, such as a Tailscale name, add it to `"allowedHosts"` in
`coordinator.json`. To let a browser-based tool such as an MCP inspector call the coordinator, add the tool's origin
to `"allowedOrigins"`.

Job output can't act as the dashboard. Artifacts download as attachments (`application/octet-stream`), and every API
answer carries `Content-Security-Policy: sandbox; default-src 'none'` and `X-Content-Type-Options: nosniff`.

## Switching an existing pool to keys

This applies only to a pool installed before Maison had keys, whose `coordinator.json` has no `requireAuth` or says
`"requireAuth": false`. Such a pool uses two shared tokens from that file. Until the switch-over ends them,
`clientToken` works like an owner key and `enrollmentToken` like a worker key. The
[runbook](RUNBOOK.md#switch-an-existing-pool-to-keys-and-https) has the steps in order.

```bash
maison coordinator switch-over start      # machines without a key keep working for 24 hours
maison coordinator switch-over start --hours 48
maison coordinator switch-over finish     # from now on, every request needs a key
maison coordinator switch-over abort      # only before finish
```

`start` turns on HTTPS and keys, and then the coordinator needs a restart. Until the window ends, plain HTTP and
requests without keys keep working. Workers on the shared token keep running jobs, ask to join and appear on the
Access page. Once approved, each one saves its own key and the key pin, and moves to wss. During the window, the
usual check that a worker is at most one version behind is suspended.

`finish` ends the window and the shared `enrollmentToken` and `clientToken`. `abort` stops requiring keys and accepts
plain HTTP beside HTTPS, which it records as `"plainHttp": true`.
