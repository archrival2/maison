# Run Maison from a git checkout

This page is for someone who works on Maison itself. After reading it, you can run a coordinator and workers from a git
checkout, and update them. Everyone else [installs a package](install.md).

Put the checkout somewhere permanent, because the services run it from there. Get the code by cloning it, and build it:

```bash
npm ci && npm run build
```

Then run setup from the checkout. It is the same setup as the installers', with the same questions, and it makes the
same services:

```bash
bin/maison setup
```

On Windows that is `bin\maison setup`, and Windows asks once for an administrator. There, setup also makes sure that
other accounts of the PC can't change the checkout, because Maison's services run the code in it.

[Install](install.md) describes what setup asks, and the [install reference](install-reference.md) its steps and options
for an unattended run. A checkout finds its data folder in this order: `$MAISON_HOME`, then a `maison-data` folder
next to the checkout, then the usual folder for the OS.

To type `maison` instead of `bin/maison`, link it into a folder on your PATH. On Windows, add `<checkout>\bin` to your
user PATH instead.

```bash
mkdir -p ~/.local/bin && ln -sf "$PWD/bin/maison" ~/.local/bin/maison
```

On Linux, run `sudo loginctl enable-linger $USER` once, to keep the services running after you sign out.

If a firewall is on, let other machines reach the coordinator on TCP port 7878. They find it by mDNS, on UDP port 5353.
The Windows installer makes those rules, but a checkout doesn't. In PowerShell as an administrator:

```powershell
$node = (Get-Command node).Source
New-NetFirewallRule -DisplayName "maison coordinator (TCP 7878)" -Direction Inbound -Protocol TCP `
  -LocalPort 7878 -Program $node -Profile Private -Action Allow
New-NetFirewallRule -DisplayName "maison coordinator (mDNS)" -Direction Inbound -Protocol UDP `
  -LocalPort 5353 -Program $node -Profile Private -Action Allow
```

## Update a checkout

The dashboard and `maison update` don't update a checkout. Get the version you want with git, build it, and refresh the
service. `ROLE` is `coordinator`, `worker`, or `both`, and `DATA` is this machine's data folder:

```bash
git checkout main && git pull
npm ci && npm run build
bin/maison setup service --role ROLE --data DATA --start
```

Always give the data folder: with another one, setup makes a new, empty pool there. It is the folder with
`config/coordinator.json` or `config/worker.json`. The service has it as `MAISON_HOME`: `systemctl --user cat
maison-ROLE` shows it on Linux, and the files `io.github.archrival2.maison.*` in `~/Library/LaunchAgents` on macOS.

Update the coordinator first, then the workers. To go back, do the same with an older version: `git checkout <tag>` in
place of the first line, the workers first and the coordinator last.

Maison's earlier scripts pointed `origin` at a `maison.git` of the coordinator, which nothing updates any more. If
`git remote get-url origin` shows that, set it to your Git host with `git remote set-url origin URL`.

A newer coordinator may have changed the database. The older one then doesn't start, and its log says so. The copy from
before the change is `<data>/db/maison.db.v<schema>.bak`. Stop the coordinator, move `maison.db`, `maison.db-wal` and
`maison.db-shm` elsewhere, and copy that file to `maison.db`. Jobs since the update are only in the files you moved.

## Remove it

```bash
bin/maison helper uninstall
bin/maison setup uninstall --role ROLE --data DATA
```

This removes the services and keeps the data and work folders. Add `--remove-data` to the second command to delete
those too. Then delete the link to `maison`, the firewall rules if you made them, and the checkout.

It also removes the services that Maison's earlier install scripts made. On Windows those were made with NSSM.
