#!/usr/bin/env node
import "@maison/shared/node-check"; // first: an old Node gets a plain sentence
import { dbProblem } from "./sqlite.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { Bonjour } from "bonjour-service";
import { keysListText, keyCreatedText, keyRevokedText, stopChild, MDNS_TYPE, buildInfo, maisonHome, noteStarted, parseScopes, setupProcessLogging, spkiPin, loadConfigFile, writeSecretJson, CONFIG_SCHEMA_VERSION, lanAddresses, answerUnicast } from "@maison/shared";
import { ensureTls, ownNames, type TlsFiles } from "./tls.js";
import { BackupError, MIN_PASSPHRASE, restoreInto, writeBackup } from "./backup.js";
import { copyDatabaseCommand, nightlyBackup } from "./backups.js";
import { loadOrInitConfig, coordinatorConfigPath } from "./config.js";
import { openDb } from "./db.js";
import { Coordinator } from "./core.js";
import { startServer } from "./server.js";
import { log } from "./log.js";
import { Auth } from "./auth.js";
import { Access } from "./access.js";
import { inRelease, onTaskStop, serviceCommand } from "@maison/shared";

import { programCheck } from "@maison/shared/help";

if (process.argv[2] === "service") process.exit(await serviceCommand("coordinator", process.argv.slice(3)));

// The pool starts these two itself, so they aren't among the commands.
if (process.argv[2] === "nightly-backup") process.exit(await nightlyBackup(process.argv[3]));
if (process.argv[2] === "copy-database") process.exit(copyDatabaseCommand(process.argv[3], process.argv[4]));

// --help, --version and a mistyped command are answered before anything else: loading the config creates it.
{
  const early = programCheck("coordinator", process.argv.slice(2));
  if (early) {
    (early.code ? console.error : console.log)(early.text);
    process.exit(early.code);
  }
}

/** The setup link goes to a file readable by this account only (mode 600 in a 700 folder). */
function writeSetupLink(configDir: string, url: string, expiresAt: number) {
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const f = path.join(configDir, "setup-link.txt");
  fs.writeFileSync(f, `${url}\n# one-time; valid until ${new Date(expiresAt).toISOString()}; whoever opens it becomes the owner\n`, { mode: 0o600 });
  fs.chmodSync(f, 0o600);
}

setupProcessLogging();
const cmd = process.argv[2];
if (cmd === "backup" || cmd === "restore") process.exit(await backupCommand(cmd));
if (cmd !== "init" && maisonHome() && !fs.existsSync(coordinatorConfigPath())) {
  // A data folder that holds a worker's config but no coordinator's: never become a coordinator by accident.
  if (fs.existsSync(path.join(path.dirname(coordinatorConfigPath()), "worker.json")) || cmd !== undefined && cmd !== "run") {
    console.error(`${coordinatorConfigPath()} does not exist${fs.existsSync(path.join(path.dirname(coordinatorConfigPath()), "worker.json")) ? " (this data folder belongs to a worker)" : ""}: refusing to start. To make this machine a coordinator: maison-coordinator init`);
    process.exit(78);
  }
}
// Never create the data root implicitly: if it lives on an external volume that isn't mounted,
// mkdir -p would silently create it on the boot disk instead. `init` (setting up a new install) creates
// the folder itself, but only when the folder it goes in exists.
if (cmd === "init" && !makeHome(maisonHome())) process.exit(75);
if (!fs.existsSync(maisonHome())) {
  console.error(`${new Date().toISOString()} ERROR data directory ${maisonHome()} does not exist (volume not mounted?); refusing to start`);
  process.exit(75);
}
// init --port N: the port a new config gets.
const portArg = cmd === "init" && process.argv.includes("--port") ? process.argv[process.argv.indexOf("--port") + 1] : undefined;
if (portArg !== undefined && !(/^\d+$/.test(portArg) && +portArg >= 1 && +portArg <= 65535)) {
  console.error(`--port needs a port number (1-65535), not ${portArg ?? "nothing"}`);
  process.exit(2);
}
let loaded: ReturnType<typeof loadOrInitConfig>;
try {
  loaded = loadOrInitConfig(portArg === undefined ? undefined : +portArg);
} catch (e: any) {
  console.error(`${e.message}; refusing to start`);
  process.exit(78);
}
const { config, created, file, paths } = loaded;
for (const n of loaded.notes) console.log(n);

if (cmd === "init") {
  console.log(`${created ? "Created" : "Using existing"} coordinator config: ${file}`);
  console.log(`Data root: ${paths.home}`);
  // Made now, so that setup can have this machine's browsers trust them before the coordinator starts.
  if (config.tls === "auto") ensureTls(paths.config, config.publicUrl, config.allowedHosts ?? []);
  console.log("Tokens are stored in that file (enrollmentToken for workers, clientToken for MCP clients / CLI).");
  process.exit(0);
}
if (cmd === "print-token") {
  // Explicit, local-only helper so tokens never need to be copied out of the file by hand.
  const which = process.argv[3];
  if (which !== "enrollment" && which !== "client") {
    console.error("usage: maison coordinator print-token enrollment|client");
    process.exit(2);
  }
  process.stdout.write((which === "enrollment" ? config.enrollmentToken : config.clientToken) + "\n");
  process.exit(0);
}

if (cmd === "reset-owner") {
  // Owner recovery, run locally by an administrator: owner dashboard sessions end, and a new setup link.
  fs.mkdirSync(paths.db, { recursive: true });
  const db = openDb(paths.db);
  const auth = new Auth(db, config);
  const r = new Access(db, auth).resetOwner();
  auth.close();
  db.close();
  const url = `${config.publicUrl.replace(/\/+$/, "")}/setup#token=${r.secret}`;
  writeSetupLink(paths.config, url, r.expiresAt);
  console.error(`${r.sessionsEnded} owner dashboard session(s) ended. A new one-time setup link (valid 30 minutes) is in ${path.join(paths.config, "setup-link.txt")}:`);
  process.stdout.write(url + "\n");
  process.exit(0);
}

if (cmd === "switch-over") {
  // The switch-over of an existing pool to keys and HTTPS, in coordinator.json; restart the coordinator after.
  //   start [--hours 24]: HTTPS on, keys required, but plain HTTP and requests without keys keep working until then
  //   finish: end the grace window now (and stop accepting the old shared tokens)
  //   abort: back to plain HTTP without keys (rolling back to a version without keys works only before finish)
  const sub = process.argv[3];
  const i = process.argv.indexOf("--hours");
  const hours = i > 0 ? Number(process.argv[i + 1]) : 24;
  const data = { ...((loadConfigFile(file, "coordinator").data ?? {}) as Record<string, unknown>) };
  if (sub === "start") {
    if (!(hours > 0 && hours <= 24 * 14)) throw new Error("--hours: 1 to 336");
    if (typeof data.tls !== "object") data.tls = "auto";
    Object.assign(data, { requireAuth: true, graceUntil: new Date(Date.now() + hours * 3600_000).toISOString() });
    delete data.legacyTokens;
    delete data.plainHttp;
  } else if (sub === "finish") {
    Object.assign(data, { requireAuth: true, legacyTokens: false });
    delete data.graceUntil;
    delete data.plainHttp;
  } else if (sub === "abort") {
    // HTTPS stays (machines that pinned the key use it) and plain HTTP is accepted again, without keys.
    Object.assign(data, { requireAuth: false, plainHttp: true });
    delete data.graceUntil;
    delete data.legacyTokens;
  } else {
    console.error("usage: maison coordinator switch-over start [--hours 24] | finish | abort");
    process.exit(2);
  }
  fs.copyFileSync(file, `${file}.bak`);
  fs.chmodSync(`${file}.bak`, 0o600);
  writeSecretJson(file, { ...data, schemaVersion: CONFIG_SCHEMA_VERSION.coordinator });
  console.log(
    sub === "start"
      ? `Switch-over started: HTTPS and keys, with plain HTTP and requests without keys still accepted until ${data.graceUntil}. Restart the coordinator now. Then: approve each worker on the access page (or give it a join code), run maison login on each machine with the CLI, maison setup for each agent, and finish with maison coordinator switch-over finish.`
      : sub === "finish"
        ? "Switch-over finished: HTTPS and keys required, the shared enrollment and client tokens no longer work. Restart the coordinator now."
        : "Switch-over aborted: no keys needed again, and plain HTTP works beside HTTPS. Restart the coordinator now.",
  );
  process.exit(0);
}

if (cmd === "key") {
  // Local key management on the coordinator machine (whoever can read its data folder is its administrator).
  // The new key goes to stdout only, once: pipe it where it belongs (maison config --token-stdin).
  const [sub, arg] = [process.argv[3], process.argv[4]];
  const flag = (n: string) => {
    const i = process.argv.indexOf(n);
    return i > 0 ? process.argv[i + 1] : undefined;
  };
  // stdout carries only the new key; everything else goes to stderr.
  log.info = (m: string) => console.error(m);
  fs.mkdirSync(paths.db, { recursive: true });
  const db = openDb(paths.db);
  const auth = new Auth(db, config);
  try {
    // The same subcommands, options and output as `maison keys` (one definition, and one text, in @maison/shared).
    if (sub === "create" && arg) {
      if (!flag("--scopes")) throw new Error("needs --scopes, such as submit,read. The scopes are owner, settings, submit, read, models and worker.");
      const { key, row } = auth.createKey(arg, parseScopes(flag("--scopes")!), flag("--profile"));
      console.error(keyCreatedText(row));
      process.stdout.write(key + "\n");
    } else if (sub === "list" || sub === undefined) {
      const keys = auth.listKeys();
      console.log(process.argv.includes("--json") ? JSON.stringify(keys, null, 2) : keysListText(keys));
    } else if (sub === "revoke" && arg) {
      if (!process.argv.includes("--yes") && !process.argv.includes("-y") && process.stdin.isTTY && process.stderr.isTTY) {
        const rl = (await import("node:readline/promises")).createInterface({ input: process.stdin, output: process.stderr });
        const a = (await rl.question(`Revoke the key ${arg}? Everything that uses it stops working. [y/N] `)).trim().toLowerCase();
        rl.close();
        if (a !== "y" && a !== "yes") {
          console.error("maison coordinator key revoke: nothing done");
          process.exit(1);
        }
      }
      const r = auth.revokeKey(arg);
      if (!r) throw new Error(`no key ${arg}. Run maison coordinator key list to see them.`);
      console.log(keyRevokedText(r));
    } else throw new Error(`${sub ?? ""} isn't a key command. Run maison coordinator key --help for the list.`);
  } catch (e: any) {
    console.error(`maison coordinator key${sub && ["create", "list", "revoke"].includes(sub) ? ` ${sub}` : ""}: ${e.message}`);
    process.exitCode = 2;
  } finally {
    auth.close();
    db.close();
  }
  process.exit();
}

for (const d of [paths.db, paths.bundles, paths.logs]) fs.mkdirSync(d, { recursive: true });
// Keep Spotlight from indexing bundles/clones/caches on the data volume.
try {
  fs.writeFileSync(`${paths.home}/.metadata_never_index`, "");
} catch {}

const db = await openDbOrSay(paths.db);
const coord = new Coordinator(db, {
  defaultTimeoutSec: config.defaultTimeoutSec,
  retentionDays: config.retentionDays,
  pinnedOfflineGraceMs: config.pinnedOfflineGraceSec * 1000,
  storeDir: path.join(paths.home, "coordinator", "repos"),
  bundlesDir: paths.bundles,
  assetsDir: paths.assets,
  artifactMaxMB: config.artifactMaxMB,
  pluginOutputMaxMB: config.pluginOutputMaxMB,
  artifactRetentionDays: config.artifactRetentionDays,
  artifactMinFreeMB: config.artifactMinFreeMB,
  assetRetentionDays: config.assetRetentionDays,
  definitions: config.definitions,
  approvedPlugins: config.approvedPlugins,
  sandbox: config.sandbox,
  agents: config.agents,
  disabledPlugins: config.disabledPlugins,
  aiSummaries: { enabled: config.aiSummaries, workers: config.aiSummaryWorkers },
  models: config.models,
  gateway: { concurrency: config.llmConcurrency },
});
await coord.store.migrateLegacyRefs();
void coord.gcBundles().catch((e) => log.error("bundle gc failed", e));
// Serve Maison's own bare repo (next to this checkout) so workers can update with git fetch.
if (!config.gitRepos && !inRelease()) {
  const sibling = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../maison.git");
  if (fs.existsSync(path.join(sibling, "HEAD"))) config.gitRepos = { "maison.git": sibling };
}
if (config.gitRepos) log.info(`serving git: ${Object.entries(config.gitRepos).map(([n, d]) => `/git/${n} -> ${d}`).join(", ")}`);
// HTTPS: the coordinator's own certificates, or the owner's files. The public address becomes https.
let tlsFiles: TlsFiles | undefined;
const loadTls = (): TlsFiles | undefined => {
  if (!config.tls || config.tls === "off") return undefined;
  if (config.tls === "auto") return ensureTls(paths.config, config.publicUrl, config.allowedHosts ?? []);
  const cert = fs.readFileSync(config.tls.cert, "utf8");
  // The pin is the top certificate in the file's chain (its issuer, or the certificate itself).
  const certs = cert.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
  const top = certs[certs.length - 1] ?? cert;
  return { key: fs.readFileSync(config.tls.key, "utf8"), cert, ca: top + "\n", pin: spkiPin(top), names: [] };
};
tlsFiles = loadTls();
if (tlsFiles) {
  config.publicUrl = config.publicUrl.replace(/^http:/, "https:");
  log.info(`https on (same port): key pin ${tlsFiles.pin}${config.graceUntil && Date.parse(config.graceUntil) > Date.now() ? `; switch-over grace window until ${config.graceUntil} (plain HTTP and requests without keys still work)` : ""}`);
}
let server: Awaited<ReturnType<typeof startServer>>;
try {
  server = await startServer(coord, config, { tls: tlsFiles, configFile: file, home: maisonHome() });
} catch (e: any) {
  // Say what to do rather than crash with a stack (a service manager restarts it and says it again).
  if (e?.code === "EADDRINUSE") log.error(`port ${config.port} is in use by another program (or another coordinator); free it, or set "port" in ${file} (and give workers the new address) and restart`);
  else if (e?.code === "EACCES") log.error(`not allowed to listen on port ${config.port}; ports below 1024 need special rights: set "port" in ${file} to 1024 or above and restart`);
  else throw e;
  process.exit(78);
}
if (config.tls === "auto") {
  // Renew the server certificate (same keys) when it nears expiry or this machine's addresses change.
  setInterval(() => {
    try {
      const t = ensureTls(paths.config, config.publicUrl, config.allowedHosts ?? []);
      if (t.cert !== tlsFiles?.cert || t.named?.cert !== tlsFiles?.named?.cert) ((server as any).reloadTls as (t: TlsFiles) => void)?.(t), (tlsFiles = t);
    } catch (e) {
      log.error("certificate renewal failed", e);
    }
  }, 6 * 3600_000).unref();
}
noteStarted(paths.home, "coordinator");
// First run with keys required and no owner yet: a one-time setup link, in a file only this machine's administrator
// (whoever can read the data folder) can read. Whoever opens it becomes the owner.
if (config.requireAuth && coord.access && !coord.access.hasOwner()) {
  const l = coord.access.newSetupLink();
  writeSetupLink(paths.config, `${config.publicUrl.replace(/\/+$/, "")}/setup#token=${l.secret}`, l.expiresAt);
  log.info(`no owner yet: open the one-time setup link in ${path.join(paths.config, "setup-link.txt")} (valid 30 minutes; maison coordinator reset-owner makes a new one)`);
}
log.info(`maison coordinator listening on ${config.host}:${config.port} (public ${config.publicUrl}); auth ${config.requireAuth ? "required" : "OFF"}; data ${paths.home}; config ${file}`);

// mDNS advertisement. Never let a userland responder claim the machine's own "<host>.local" name:
// bonjour-service answers for its `host`, which made mDNSResponder see a conflict and rename this Mac
// (mac-mini -> mac-mini-2, -3, ...). On macOS register through the system responder
// (dns-sd); elsewhere use bonjour-service with a distinct host name.
let bonjours: Bonjour[] = [];
let dnsSd: ChildProcess[] = [];
if (config.mdns) {
  const short = os.hostname().replace(/\.local$/, "").split(".")[0];
  // The key pin is only a hint to compare by eye (mDNS is unauthenticated); clients pin what they see when they join.
  const txt = { path: "/mcp", ws: "/ws", url: config.publicUrl, v: "1", ...(tlsFiles ? { pin: tlsFiles.pin } : {}) };
  const ads = [{ instance: `maison on ${short}`, type: MDNS_TYPE }];
  try {
    if (process.platform === "darwin") {
      for (const ad of ads) {
        // A dns-sd left behind by a previous coordinator killed with SIGKILL would duplicate the record.
        spawnSync("/usr/bin/pkill", ["-f", `^/usr/bin/dns-sd -R ${ad.instance} `]);
        const p = spawn("/usr/bin/dns-sd", ["-R", ad.instance, `_${ad.type}._tcp`, "local", String(config.port), ...Object.entries(txt).map(([k, v]) => `${k}=${v}`)], {
          stdio: "ignore",
        });
        p.on("error", (e) => log.warn(`dns-sd for _${ad.type}._tcp: ${e.message}`));
        p.on("exit", (code) => log.warn(`dns-sd for _${ad.type}._tcp exited (${code}); that advertisement stopped`));
        dnsSd.push(p);
      }
    } else {
      // One responder per LAN IPv4 interface: multicast-dns sends through one interface otherwise, so a machine
      // with Docker, WSL or VPN interfaces could announce itself on the wrong one only. The first probes for its
      // name; the others answer as the same host (probing would take the first for a conflict).
      const v4 = [...new Set(lanAddresses().filter((a) => a.family === "IPv4").map((a) => a.address))];
      bonjours = (v4.length > 1 ? v4 : [undefined]).map((iface) => new Bonjour((iface ? { interface: iface } : {}) as any, (e: Error) => log.warn(`mDNS: ${e.message}`)));
      bonjours.forEach((b, n) => {
        // An answer or a port that fails (the network went away) costs the search, not the coordinator.
        for (const ev of ["error", "warning"]) (b as any).server.mdns.on(ev, (e: Error) => log.warn(`mDNS: ${e.message}`));
        for (const ad of ads) b.publish({ name: ad.instance, type: ad.type, port: config.port, host: `maison-${short}.local`, txt, probe: n === 0 });
        answerUnicast(b, (m) => log.warn(m)); // Also by unicast to whoever asked (avahi next to it, Wi-Fi)
      });
      if (v4.length > 1) log.info(`mDNS on ${v4.length} interfaces: ${v4.join(", ")}`);
    }
    log.info(`advertising ${ads.map((a) => `"${a.instance}" as _${a.type}._tcp`).join(" and ")} on port ${config.port}`);
  } catch (e) {
    log.warn(`mDNS advertisement failed: ${(e as Error).message}`);
  }
}

// If the data volume disappears (e.g. external disk unplugged), exit so launchd's PathState
// keeps us down until it is mounted again, instead of failing every request.
setInterval(() => {
  if (!fs.existsSync(paths.db)) {
    log.error(`data directory ${paths.home} is gone (volume unmounted?); exiting`);
    process.exit(75);
  }
}, 5000).unref();

const shutdown = (sig: string) => {
  log.info(`${sig}: shutting down`);
  coord.msessions?.saveRunning();
  for (const b of bonjours) b.unpublishAll(() => b.destroy());
  for (const p of dnsSd) stopChild(p);
  // The database closes once the requests still running are done (server.close waits up to 5 s for them).
  const done = () => {
    db.close();
    process.exit(0);
  };
  server.close(() => done());
  setTimeout(done, 8000).unref();
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
onTaskStop(shutdown);
process.on("exit", () => dnsSd.forEach((p) => stopChild(p)));
process.on("uncaughtException", (e) => {
  log.error("uncaught exception", e);
  process.exit(1);
});

/**
 * Open the database for the coordinator. Another program holding it locked (a backup, a second coordinator)
 * is waited for, up to a minute, and room on a full disk however long it takes, saying so; a damaged database stops
 * the start with what to do, and nothing in the data folder is changed.
 */
async function openDbOrSay(dir: string): Promise<ReturnType<typeof openDb>> {
  const file = path.join(dir, "maison.db");
  let until = Date.now() + 60_000;
  for (let said = false; ; ) {
    try {
      const db = openDb(dir);
      // Opening only reads; the coordinator writes at once. A lock another program holds shows here, not later.
      try {
        db.exec("BEGIN IMMEDIATE; ROLLBACK");
      } catch (e) {
        db.close();
        throw e;
      }
      return db;
    } catch (e) {
      const p = dbProblem(e, file);
      if (p?.kind === "full") until = Date.now() + 60_000;
      if (p?.kind === "full" || (p?.kind === "busy" && Date.now() < until)) {
        if (!said) log.warn(`${p.message} Waiting${p.kind === "full" ? " for room" : " up to a minute"}.`);
        said = true;
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }
      if (!p) throw e;
      log.error(p.message);
      console.error(p.message);
      process.exit(78);
    }
  }
}

/**
 * backup FILE / restore FILE. The passphrase comes from --passphrase-file, MAISON_BACKUP_PASSPHRASE or, at a
 * terminal, a prompt (twice for a backup). Restore goes into an empty install: run it before the first start.
 */
/** For init and restore: create the data folder if missing, but only its last level (never a whole path). */
function makeHome(home: string): boolean {
  if (fs.existsSync(home)) return true;
  const parent = path.dirname(path.resolve(home));
  if (!fs.existsSync(parent)) {
    console.error(`the data folder's parent ${parent} does not exist (a volume not mounted, or a typo?): create it first, then run this again`);
    return false;
  }
  fs.mkdirSync(home, { mode: 0o700 });
  console.log(`created the data folder ${home}`);
  return true;
}

async function backupCommand(which: "backup" | "restore"): Promise<number> {
  const args = process.argv.slice(3);
  const file = args.find((a, i) => !a.startsWith("--") && !["--passphrase-file", "--public-url"].includes(args[i - 1]));
  const opt = (n: string) => {
    const i = args.indexOf(n);
    return i >= 0 ? args[i + 1] : undefined;
  };
  if (!file) {
    console.error(`maison coordinator ${which}: needs FILE. Run maison coordinator ${which} --help for the usage.`);
    return 2;
  }
  const home = maisonHome();
  try {
    const pass = await passphrase(opt("--passphrase-file"), which === "backup");
    if (which === "backup") {
      const out = path.resolve(file);
      const r = await writeBackup({ home, out, passphrase: pass, withAssets: args.includes("--with-assets"), withArtifacts: args.includes("--with-artifacts"), commit: buildInfo().commit });
      console.log(`backup written: ${out} (${(r.bytes / 1048576).toFixed(1)} MB, ${r.files} files: ${r.includes.join(", ")}), encrypted with your passphrase; without it the backup can't be restored`);
      return 0;
    }
    if (fs.existsSync(path.join(home, "db", "maison.db")) || fs.existsSync(coordinatorConfigPath())) {
      console.error(`${home} already holds a coordinator (db/maison.db or config/coordinator.json): restore goes into an empty install. Move that data folder away first, or set MAISON_HOME to an empty one.`);
      return 78;
    }
    if (!makeHome(home)) return 75;
    const r = await restoreInto(path.resolve(file), pass, home);
    console.log(`restored ${r.files} files into ${home} from a backup of ${r.manifest.host} made ${r.manifest.createdAt} (${r.manifest.includes.join(", ")})`);
    for (const n of afterRestore(home, opt("--public-url"), r.manifest.host)) console.log(n);
    return 0;
  } catch (e: any) {
    console.error(`${which} failed: ${e.message}`);
    return e instanceof BackupError ? 65 : 1;
  }
}

/** The passphrase: a file (first line), the environment, or a prompt without echo. */
async function passphrase(fileArg: string | undefined, confirm: boolean): Promise<string> {
  if (fileArg) return fs.readFileSync(fileArg, "utf8").split(/\r?\n/)[0];
  if (process.env.MAISON_BACKUP_PASSPHRASE) return process.env.MAISON_BACKUP_PASSPHRASE;
  if (!process.stdin.isTTY) throw new BackupError("no passphrase: give --passphrase-file, set MAISON_BACKUP_PASSPHRASE, or run it at a terminal");
  const ask = (q: string) =>
    new Promise<string>((resolve) => {
      process.stderr.write(q);
      const stdin = process.stdin;
      stdin.setRawMode(true);
      stdin.resume();
      let got = "";
      const on = (d: Buffer) => {
        for (const ch of d.toString("utf8")) {
          if (ch === "\r" || ch === "\n") {
            stdin.setRawMode(false);
            stdin.pause();
            stdin.off("data", on);
            process.stderr.write("\n");
            return resolve(got);
          }
          if (ch === "\u0003") process.exit(130);
          if (ch === "\u007f") got = got.slice(0, -1);
          else got += ch;
        }
      };
      stdin.on("data", on);
    });
  const a = await ask(confirm ? `passphrase for the backup (at least ${MIN_PASSPHRASE} characters; keep it safe: without it the backup can't be restored): ` : "passphrase: ");
  if (confirm && (await ask("again: ")) !== a) throw new BackupError("the two passphrases differ");
  return a;
}

/**
 * After a restore on another machine: the public address follows this machine (--public-url, or this host's name
 * when the old address names another machine); absolute paths in the settings that don't exist here are listed.
 */
function afterRestore(home: string, publicUrl: string | undefined, fromHost: string): string[] {
  const notes: string[] = [];
  const file = path.join(home, "config", "coordinator.json");
  const data = (loadConfigFile(file, "coordinator").data ?? {}) as Record<string, any>;
  const old = String(data.publicUrl ?? "");
  let next = publicUrl;
  if (!next && old) {
    try {
      const u = new URL(old);
      // This machine's own names and addresses (ownNames adds the URL's host too, so give it none).
      const mine = ownNames("http://0.invalid");
      const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
      if (!["localhost", "127.0.0.1", "::1"].includes(host) && ![...mine.dns, ...mine.ips].includes(host)) {
        u.hostname = `${os.hostname().replace(/\.local$/, "").split(".")[0].toLowerCase()}.local`;
        next = u.toString().replace(/\/$/, "");
      }
    } catch {}
  }
  if (next && next !== old) {
    data.publicUrl = next;
    writeSecretJson(file, data);
    notes.push(`public address: ${old || "(none)"} -> ${next} (this machine). Workers that use mDNS find it by themselves; others need their coordinatorUrl changed.`);
  }
  if (fs.existsSync(path.join(home, "config", "tls", "ca.key")))
    notes.push(`certificates: the same keys, so workers and CLIs that pinned ${fromHost}'s coordinator still trust this one; its certificate is reissued for this machine's names at first start. Browsers that trusted the old name need the CA certificate again (the dashboard's Trust page).`);
  const paths = [data.definitions, data.gitRepos && Object.values(data.gitRepos), data.tls?.cert, data.tls?.key].flat().filter((x): x is string => typeof x === "string" && path.isAbsolute(x));
  const missing = paths.filter((p) => !fs.existsSync(p));
  if (missing.length) notes.push(`settings name folders or files that aren't on this machine: ${missing.join(", ")} (edit ${file})`);
  notes.push("start the coordinator as usual; it opens the restored database (a newer Maison upgrades it, keeping a copy).");
  return notes;
}
