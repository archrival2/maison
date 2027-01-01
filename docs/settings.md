# Settings, profiles and secrets

This page is for the owner of a Maison pool. After reading it you can change the coordinator's and the workers'
settings from the dashboard or the API, and narrow what one client gets with a profile. You can also give jobs
secrets and move a worker's bulky folders to another disk.

## The settings page

The settings page is `/settings` on the dashboard. It needs an owner sign-in or a key with the `settings` scope
(see [keys and scopes](access.md#keys-and-scopes)).

Each setting shows the value in effect, also when the file doesn't name it. A change is saved as you make it, and the
message that says so has an Undo. "Find a setting" searches the whole page. The page has these parts:

- **Machines**: when each machine takes jobs, how many at once, and how much disk space Maison may use there. "Change"
  also shows where the machine's files are.
- **Jobs**: the time limit, how long results are kept, the [sandbox](sandbox.md) rule and the projects you trust. The
  [secrets](#secrets) are here too, and the [plugins](plugins.md): turn one off, or approve one a repository brings.
- **Local AI**: the model servers found on your machines. Turn on the ones Maison may use, let one load models, or add
  a server by its address. See [local models](models.md).
- **Access**: the apps, browsers and machines that can use the pool, with their keys. It needs an owner sign-in. See
  [the Access page](access.md#the-access-page).
- **Backups**: a backup every night, with its folder, time and passphrase, and how the last one went. See
  [nightly backups](RUNBOOK.md#nightly-backups).
- **Updates**: checking for a new version of Maison, updating every machine with one button, and going back. See
  [updating](updating.md#update-every-machine-from-the-dashboard).
- **Advanced**: size limits, the address and the port.
- **Recent changes**: every change, with who made it and what it was before. Undo puts the old value back.

The files stay the source of truth. The page changes the coordinator's `coordinator.json` or the machine's
`worker.json`, after checking the value against the file's schema. Most changes take effect at once, and the message
says when one waits for a restart. A machine that is offline gets its change when it reconnects. A hand edit of either
file shows up on the page within seconds.

Some settings are only in the files or the API: profiles, schedule rules, extra definition folders, labels, tool paths
and probes. Sign-in, HTTPS and the allowed hosts can be changed only by editing the file on the coordinator's machine.
Tokens are never shown. Settings that name programs or folders to run code from need the owner:
[access](access.md#keys-and-scopes) lists them.

## The settings API

The API does the same as the page:

| Request | What it does |
|---|---|
| `GET /api/settings` | the coordinator's and the workers' settings |
| `PUT /api/settings/coordinator` | change a setting in `coordinator.json` |
| `PUT /api/settings/workers/<id>` | change a setting in that worker's `worker.json` |
| `GET /api/backups`, `PUT /api/backups` | the nightly backup: `on`, `folder`, `at`, `keep`, and a new `passphrase`; only the owner sets the folder and passphrase |
| `POST /api/backups/run` | make a backup now |
| `GET /api/settings/history` | the changes: 100 by default, up to 500 with `?limit=` |
| `POST /api/settings/history/<id>/undo` | put back the value from before that change, unless it was changed again since (409) |

A `PUT` takes `{"key": ..., "value": ...}`, and a `value` of `null` puts the default back. This body, sent to
`/api/settings/workers/pc-1`, gives the worker pc-1 four job slots:

```json
{ "key": "maxConcurrentJobs", "value": 4 }
```

To replace a list safely, add `"was"` with the value you read. If it was changed since, the answer is 409 and nothing
changes.

## Profiles

A profile narrows what one client gets: its tools, its models, the default needs of its jobs and a cap on their
timeout. Profiles are in `coordinator.json`:

```json
"profiles": {
  "codex": {
    "tools": ["run", "job", "list_artifacts", "fetch_artifacts", "workers"],
    "models": ["qwen*"],
    "maxTimeoutSec": 1800
  },
  "ci": { "needs": { "os": "linux", "labels": ["ci"] } }
},
"clientProfiles": { "claude-code": "codex" }
```

A client gets a profile in one of three ways:

- from its key: `maison keys create NAME --scopes submit,read --profile codex`;
- from the address it uses: `/mcp/p/codex`, `/v1/p/codex/chat/completions`, or `maison mcp --profile codex`;
- from its MCP client name, through `clientProfiles`, when nothing else picks a profile.

A tool list must also have the tools that its tools tell the client to call. `run`, for example, says to call `job`
while a job is still running, and `fetch_artifacts` for its output files. The settings API refuses a list that
leaves one out and says what to add. For a list edited by hand in `coordinator.json`, the coordinator logs a warning
when it starts.

A client with several profiles gets only what all of them allow. A profile never adds to what the key allows: with
keys on, `/mcp/p/<name>` can only narrow. [SECURITY.md](../SECURITY.md#profiles) says what a profile limits on
routes other than MCP.

## Secrets

A secret is a named value, such as an npm token, that a job gets as an environment variable. Store it once and bind
it to the repositories whose jobs may have it. Then name the keys that may use it:

```bash
maison secrets set NPM_TOKEN - --repos my-app --keys ci,ana-laptop < token.txt
maison run --secret NPM_TOKEN
```

The owner's keys may use every secret. Any other key is refused until the secret names it. `maison keys list` shows the
keys' names, and `maison secrets set NPM_TOKEN --keys ci` changes the list and keeps the value.

`maison secrets list` shows the names and bindings, never the values. Only the owner changes where a stored secret may
be used. When a key without the `owner` scope stored one, the owner says where it may be used, with `--repos` for
example, before giving it a new value. [SECURITY.md](../SECURITY.md#secrets) says how secrets are kept, delivered and
redacted.

## The work folder

A worker keeps two kinds of files. Its data folder holds its config, key, database and logs. Its work folder holds
workspaces, clones, job folders and caches, which take most of the space. The work folder can live on another disk.
On the worker's machine, run:

```bash
# what would move, and both disks' speed:
maison worker move-data --to /Volumes/Fast/maison-work --dry-run
maison worker move-data --to /Volumes/Fast/maison-work
```

It stops the worker service, moves the folders, and starts it again. Warm workspaces stay warm. It refuses when the
new folder's disk is too small. The environment variable `MAISON_WORK` overrides the work folder. The
[runbook](RUNBOOK.md#move-a-workers-work-folder-to-another-disk) has more.
