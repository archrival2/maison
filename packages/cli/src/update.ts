// `maison update [REF]`: move this machine to another release, without a person. It downloads the release's
// archive from the coordinator, checks its SHA-256 and every file against the manifest, unpacks it beside the
// version in use, moves the `current` link (install.ts), restarts this machine's Maison services and waits until
// they run the new commit. If one doesn't come up, it moves the link back and restarts them again. `--rollback` goes
// back to the version before. Run it as the user the services run as: it needs no sudo or administrator (on Windows
// `maison setup service` gave that user the right to restart its own services).
//
// An installed Maison (MSI, pkg, deb, rpm) is updated the same way, in a folder of the user's own beside the installed
// one (packages/shared/src/hand-over.ts), and `--rollback` can go back to the installed one.
//
// The dashboard's update (packages/coordinator/src/updates.ts) runs this too, on each machine: startUpdater starts it
// with the archive already downloaded (--archive), and it leaves how it went in <data>/update-result.json, because
// the program that started it is restarted on the way.
//
// The last line is "OK: maison <commit> running" (canary-deploy.sh reads it), or "ROLLED BACK: ...".
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { appendCapped, builtAt, launchdStart, LOG_CAPS, nodeSupported, packageOf, parseJsonc, releaseRoot, renameRetrying, resolveCoordinatorUrl, restartTask, startedOn, trustCoordinatorCa, useVersion, verifiableUrl, writeUpdateResult, type CoordinatorTrust } from "@maison/shared";
import { clientConfig } from "./core.js";
import { layoutOf, verifyTree, versionsIn } from "./install.js";
import { indicatorFollow, indicatorRoots } from "./setup-indicator.js";
import { defaultData, EXIT, programEntry, serviceNode, serviceState, SetupError, type Io } from "./setup.js";
import type { Role } from "./setup-service.js";

/**
 * What stops an update before it changes anything: exit 2, "it couldn't be done". Only an update that moved the link
 * and then failed, and went back, exits 1.
 */
const cant = (message: string) => new SetupError(message, EXIT.usage);

export interface Release {
  id: string;
  version: string;
  commit: string;
  tag?: string;
  archives: { file: string; bytes: number; sha256: string; present: boolean }[];
  complete: boolean;
  uploadedAt: string;
}

/** How this machine reaches the coordinator: the CLI's own key, else the worker's (a machine with only a worker). */
export interface Client {
  base: string;
  token?: string;
  get: (p: string) => Promise<{ status: number; body: Buffer }>;
}

export function clientFor(data: string): Client {
  const c = clientConfig();
  let base = c.url;
  let token = c.token;
  let trust: CoordinatorTrust = c;
  if (c.coordinatorCa) trustCoordinatorCa(c.coordinatorCa);
  if (!base || !token) {
    try {
      const w = JSON.parse(fs.readFileSync(path.join(data, "config", "worker.json"), "utf8"));
      if (!base && typeof w.coordinatorUrl === "string") base = w.coordinatorUrl;
      token ??= w.enrollmentToken;
      if (!c.coordinatorPin) trust = w;
      if (w.coordinatorCa) trustCoordinatorCa(w.coordinatorCa);
    } catch {}
  }
  if (!base) throw cant("this machine doesn't know where the coordinator is: run maison login, or maison setup join");
  let resolved: string | undefined;
  return {
    base,
    token,
    get: async (p) => {
      // On the pool's own computer that may be 127.0.0.1, which its certificate leaves out.
      if (!resolved) {
        const url = (await resolveCoordinatorUrl(base!, undefined, { pin: trust.coordinatorPin })).replace(/\/+$/, "");
        resolved = trust.coordinatorPin ? await verifiableUrl(url.replace(/^http:/, "https:"), trust) : url;
      }
      const r = await fetch(resolved + p, { headers: token ? { authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(120_000) });
      return { status: r.status, body: Buffer.from(await r.arrayBuffer()) };
    },
  };
}

/** The release a ref names: an id, a tag, a version (the newest of it), or a commit of 7 or more characters. */
export function pickRelease(list: Release[], ref: string | undefined, coordinatorCommit: string | undefined): Release {
  const ok = list.filter((r) => r.complete);
  const say = (why: string) => cant(`${why}. The coordinator has ${ok.length ? ok.map((r) => r.id + (r.tag ? ` (${r.tag})` : "")).join(", ") : "no releases"}; maison update list shows them, and maison update upload adds one.`);
  if (!ref) {
    const c = coordinatorCommit ?? "";
    const r = c.length >= 7 && ok.find((x) => x.commit.startsWith(c.slice(0, 7)) || c.startsWith(x.commit.slice(0, 7)));
    if (!r) throw say(`the coordinator runs ${c || "an unknown commit"}, and it has no release of that commit`);
    return r;
  }
  const r =
    ok.find((x) => x.id === ref) ??
    ok.find((x) => x.tag === ref) ??
    ok.find((x) => x.version === ref) ??
    (/^[0-9a-f]{7,40}$/.test(ref) ? ok.find((x) => x.commit.startsWith(ref) || ref.startsWith(x.commit)) : undefined);
  if (!r) throw say(`no release matches ${ref}`);
  return r;
}

/** The roles installed as services on this machine: the coordinator first, so workers meet the new one. */
function installedRoles(io: Io): Role[] {
  return (["coordinator", "worker"] as Role[]).filter((r) => serviceState(r, io).installed);
}

/** Whether a service runs `root` (the link, or a package's folder), not some version's own path. */
function runsFrom(role: Role, root: string, data: string, io: Io): boolean | undefined {
  const platform = io.probe.platform;
  const unit = serviceState(role, io).unit;
  let text = "";
  try {
    if (platform === "darwin") text = fs.readFileSync(path.join(io.home ?? os.homedir(), "Library", "LaunchAgents", `${unit}.plist`), "utf8");
    else if (platform === "linux") text = fs.readFileSync(path.join(process.env.XDG_CONFIG_HOME && !io.home ? process.env.XDG_CONFIG_HOME : path.join(io.home ?? os.homedir(), ".config"), "systemd", "user", unit), "utf8");
    else if (serviceState(role, io).was === "task") text = io.run("schtasks.exe", ["/query", "/tn", unit, "/xml"]).stdout.replace(/\0/g, "").replace(/&amp;/g, "&");
    else {
      const xml = path.join(data, "service", `${unit}.xml`);
      text = fs.existsSync(xml) ? fs.readFileSync(xml, "utf8") : io.run("nssm", ["get", unit, "AppParameters"]).stdout.replace(/\0/g, "");
    }
  } catch {
    return undefined;
  }
  if (!text) return undefined;
  return text.includes(path.join(root, "lib")) || text.includes(`${root}/lib`);
}

/** Restart one role's service as this user. `work` is done while it is stopped; the service starts again also when that fails. */
async function restart(role: Role, data: string, io: Io, work?: () => void): Promise<void> {
  const platform = io.probe.platform;
  const st = serviceState(role, io);
  const domain = `gui/${process.getuid?.()}`;
  const load = () => launchdStart((c, a) => io.run(c, a), { domain, label: st.unit, file: path.join(io.home ?? os.homedir(), "Library", "LaunchAgents", `${st.unit}.plist`) });
  if (work) {
    let bad: Error | undefined;
    const between = () => {
      try {
        work();
      } catch (e) {
        bad = e as Error;
      }
    };
    const must = (r: { status: number | null; stdout: string; stderr: string }, what: string) => {
      if (r.status !== 0) throw cant(`${what} ${st.unit} failed: ${(r.stderr || r.stdout).trim()}`);
    };
    if (platform === "darwin") {
      io.run("launchctl", ["bootout", `${domain}/${st.unit}`]);
      const loaded = () => io.run("launchctl", ["print", `${domain}/${st.unit}`]).status === 0;
      for (let i = 0; i < 80 && loaded(); i++) await sleep(500);
      if (loaded()) bad = cant(`${st.unit} didn't stop within 40 seconds`);
      else between();
      must(await load(), "starting");
    } else if (platform === "linux") {
      must(io.run("systemctl", ["--user", "stop", st.unit]), "stopping");
      between();
      must(io.run("systemctl", ["--user", "start", st.unit]), "starting");
    } else if (st.was === "task") await restartTask(role, data, st.unit, between);
    else restartService(role, st.unit, io, between);
    if (bad) throw bad;
    return;
  }
  if (platform === "darwin") {
    let r = io.run("launchctl", ["kickstart", "-k", `${domain}/${st.unit}`]);
    if (r.status !== 0) r = await load(); // it isn't loaded, as after a start that failed
    if (r.status !== 0) throw cant(`restarting ${st.unit} failed: ${(r.stderr || r.stdout).trim()}`);
    return;
  }
  if (platform === "linux") {
    const r = io.run("systemctl", ["--user", "restart", st.unit]);
    if (r.status !== 0) throw cant(`restarting ${st.unit} failed: ${(r.stderr || r.stdout).trim()}`);
    return;
  }
  if (st.was === "task") {
    const r = io.run(serviceNode(io.env), [programEntry(role, { makeLink: false }), "service", "restart", "--data", data]);
    if (r.status !== 0) throw cant(`restarting ${st.unit} failed: ${(r.stderr || r.stdout).trim()}`);
    return;
  }
  restartService(role, st.unit, io);
}

function restartService(role: Role, unit: string, io: Io, between?: () => void): void {
  const stop = io.run("sc.exe", ["stop", unit]);
  // 1062: it wasn't running. 5: access denied, which setup service grants (see setup-service.ts).
  if (stop.status !== 0 && !/1062/.test(stop.stdout)) {
    if (/\b5\b|access is denied/i.test(stop.stdout + stop.stderr)) throw cant(`this account may not stop ${unit}. Run maison setup service --role ${role}: it makes a task that this account may restart.`);
    throw cant(`stopping ${unit} failed: ${(stop.stdout + stop.stderr).trim()}`);
  }
  for (let i = 0; i < 60 && serviceState(role, io).detail !== "stopped"; i++) sleepSync(500);
  between?.();
  const start = io.run("sc.exe", ["start", unit]);
  if (start.status !== 0) throw cant(`starting ${unit} failed: ${(start.stdout + start.stderr).trim()}`);
}

function tarProgram(): string {
  return process.platform === "win32" && process.env.SystemRoot ? path.join(process.env.SystemRoot, "System32", "tar.exe") : "tar";
}

function sleepSync(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const short = (c: string) => c.slice(0, 7);

/** Wait until the role runs `commit`: it says so itself once it works (a file in the data folder), or the coordinator does. */
async function runsCommit(role: Role, commit: string, data: string, client: Client | undefined, since: number, timeoutSec: number, pollSec = 2, logged: () => string = () => ""): Promise<{ ok: boolean; last: string; gaveUp?: true }> {
  const until = Date.now() + timeoutSec * 1000;
  const workerId = workerIdOf(data);
  let last = "no answer yet";
  while (Date.now() < until) {
    // It ended at the start three times: waiting longer changes nothing.
    if ((logged().match(/ couldn't start: /g)?.length ?? 0) >= 3) return { ok: false, gaveUp: true, last: `the ${role} ends as soon as it starts` };
    if (startedOn(data, role, commit, since)) return { ok: true, last: `the ${role} runs ${short(commit)}` };
    try {
      const r = client && (await client.get(role === "coordinator" ? "/healthz" : `/api/workers/${encodeURIComponent(workerId)}`));
      if (r?.status === 200) {
        const v = JSON.parse(r.body.toString("utf8"));
        // A worker's `version` is its commit; /healthz has both.
        const c = String(v.commit ?? v.version ?? "");
        last = role === "coordinator" ? `the coordinator runs ${c || "?"}` : `${workerId} is ${v.online ? "online" : "offline"} on ${c || "?"}`;
        if (c && short(c) === short(commit) && (role === "coordinator" || v.online)) return { ok: true, last };
      } else if (r) last = `the coordinator answered ${r.status}`;
    } catch (e: any) {
      last = `not answering: ${e?.cause?.code ?? e?.message ?? e}`;
    }
    await sleep(pollSec * 1000);
  }
  return { ok: false, last };
}

function workerIdOf(data: string): string {
  try {
    const w = JSON.parse(fs.readFileSync(path.join(data, "config", "worker.json"), "utf8"));
    if (typeof w.workerId === "string" && w.workerId) return w.workerId;
  } catch {}
  return os.hostname().replace(/\.local$/, "").split(".")[0]!.toLowerCase();
}

function logDeploy(data: string, line: string) {
  try {
    appendCapped(path.join(data, "logs", "deploys.log"), `${new Date().toISOString()} ${line}\n`, LOG_CAPS.deploys);
  } catch {}
}

/**
 * What a release built before manifests said it knows: its manifest doesn't say, and none of them knew a database schema after 22
 * or a config file's schemaVersion after 1 (packaging/releases.json has each one).
 */
export const SCHEMAS_BEFORE_MANIFEST: Record<string, number> = { database: 22, "coordinator-config": 1, "worker-config": 1 };

/** This machine's database schema (PRAGMA user_version), read only; undefined when it has none. */
export async function databaseSchema(file: string): Promise<number | undefined> {
  if (!fs.existsSync(file)) return undefined;
  const emit = process.emitWarning;
  // node:sqlite's notice that it is experimental, on Node 22: Maison knows (packages/coordinator/src/sqlite.ts).
  process.emitWarning = ((w: string | Error, ...rest: unknown[]) => (/^SQLite is an experimental feature/.test(typeof w === "string" ? w : w.message) ? undefined : (emit as (...a: unknown[]) => void).call(process, w, ...rest))) as typeof process.emitWarning;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
    } finally {
      db.close();
    }
  } finally {
    process.emitWarning = emit;
  }
}

/**
 * Why `target` (a release folder) can't run on this machine's data, or undefined: going back to a version that
 * knows an older database schema or config file than this machine has would leave it unable to start. Nothing is
 * changed to find out.
 */
export async function downgradeProblem(target: string, data: string): Promise<string | undefined> {
  const name = path.basename(target);
  const knows = { ...SCHEMAS_BEFORE_MANIFEST, ...(verifyTree(target).schemas ?? {}) };
  const dbFile = path.join(data, "db", "maison.db");
  const have = await databaseSchema(dbFile);
  if (have !== undefined && have > knows.database!) {
    const bak = `${dbFile}.v${knows.database}.bak`;
    const back = fs.existsSync(bak)
      ? ` The copy taken before the upgrade is ${bak}, from ${fs.statSync(bak).mtime.toISOString().slice(0, 16).replace("T", " ")}: to go back with it, stop the coordinator, put that file in place of maison.db (what happened since is lost) and run this again.`
      : " There is no copy of the database from before the upgrade, so stay on this version.";
    return `${name} can't use this machine's database: it is schema ${have}, and ${name} knows up to ${knows.database}.${back}`;
  }
  for (const [kind, file] of [["coordinator-config", "coordinator.json"], ["worker-config", "worker.json"]] as const) {
    let v: unknown;
    try {
      v = (parseJsonc(fs.readFileSync(path.join(data, "config", file), "utf8")) as { schemaVersion?: unknown } | undefined)?.schemaVersion;
    } catch {
      continue;
    }
    if (typeof v === "number" && knows[kind] !== undefined && v > knows[kind]!)
      return `${name} can't read this machine's ${file}: it is schemaVersion ${v}, and ${name} reads up to ${knows[kind]}. Stay on this version.`;
  }
  return undefined;
}

/** Download a release's archive into `dir`, checked. */
async function download(r: Release, dir: string, client: Client, io: Io): Promise<string> {
  const a = r.archives.find((x) => x.file.endsWith(".tar.gz"));
  if (!a) throw cant(`release ${r.id} has no .tar.gz archive`);
  io.say(`downloading ${a.file} (${(a.bytes / 1048576).toFixed(1)} MB) from the coordinator`);
  const got = await client.get(`/api/releases/${encodeURIComponent(r.id)}/${encodeURIComponent(a.file)}`);
  if (got.status !== 200) throw cant(`downloading ${a.file} failed: the coordinator answered ${got.status}: ${got.body.toString("utf8").slice(0, 200)}`);
  const sha = crypto.createHash("sha256").update(got.body).digest("hex");
  if (sha !== a.sha256) throw cant(`${a.file} arrived with SHA-256 ${sha}, not the release's ${a.sha256}: nothing was changed`);
  const file = path.join(dir, a.file);
  fs.writeFileSync(file, got.body);
  return file;
}

/** Check and unpack a release next to the others: <base>/maison-<id>. Returns the folder. */
async function unpack(r: Pick<Release, "id" | "version" | "commit">, base: string, fetchTo: (dir: string) => Promise<string>, io: Io): Promise<string> {
  const dest = path.join(base, `maison-${r.id}`);
  if (fs.existsSync(dest)) {
    try {
      verifyTree(dest);
      io.say(`${r.id} is already unpacked in ${dest}`);
      return dest;
    } catch (e: any) {
      throw cant(`${dest} is there but damaged (${e.message}). Move it away, then run maison update again.`);
    }
  }
  const work = fs.mkdtempSync(path.join(base, ".unpack-"));
  try {
    const file = await fetchTo(work);
    // tar is on macOS, Linux and Windows 10 and later, and reads .tar.gz on all of them. On Windows, the system's own
    // (bsdtar): Git's GNU tar, often first on PATH, reads "C:\..." as a remote host.
    const x = io.run(tarProgram(), ["-xzf", file, "-C", work]);
    if (x.status !== 0) throw cant(`unpacking ${path.basename(file)} failed: ${(x.stderr || x.stdout).trim()}`);
    const top = path.join(work, `maison-${r.version}`);
    let m;
    try {
      m = verifyTree(top);
    } catch (e: any) {
      throw cant(`the unpacked release doesn't match its manifest: ${e.message}`);
    }
    if (short(m.commit) !== short(r.commit)) throw cant(`the archive is commit ${m.commit}, not ${r.commit}`);
    fs.renameSync(top, dest);
    io.say(`unpacked and checked ${dest}`);
    return dest;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

export interface UpdateOptions {
  ref?: string;
  rollback?: boolean;
  check?: boolean;
  timeoutSec?: number;
  data?: string;
  keep?: number;
  /** The release's archive, already here and checked (the dashboard's update). `ref` is its id. */
  archive?: string;
  /** Started by a service (updater.ts): it asks no coordinator, and leaves how it went in a file. */
  service?: boolean;
  /** Going back past a change to the database: put back the copy from before it, without what happened since. */
  restoreDatabase?: boolean;
  /** The tree this runs from (tests); the running release's by default. */
  tree?: string;
  /** Seconds between checks while a service comes up (tests). */
  pollSec?: number;
}

export interface UpdateResult {
  from: string;
  to: string;
  commit: string;
  services: Role[];
  changed: boolean;
  rolledBack?: boolean;
}

/** The previous version, as the last update recorded it (the link itself only knows the current one). */
const previousFile = (base: string) => path.join(base, ".previous");
/** What it says when that was the installed Maison itself. */
const INSTALLED = "installed";

/** What a service's logs say from now on, and the line of it that explains why it didn't start. */
function logTail(role: Role, data: string, io: Io): { text: () => string; line: () => string | undefined } {
  const files = [`${role}.log`, `${role}.service.log`].map((f) => path.join(data, "logs", f));
  const size = (f: string) => fs.statSync(f, { throwIfNoEntry: false })?.size ?? 0;
  const was = files.map(size);
  const since = Math.floor(Date.now() / 1000);
  // Only what is new, as an earlier failure may be in the same file. A log that got shorter was started afresh.
  const text = () => files.map((f, i) => (size(f) !== was[i]! ? fs.readFileSync(f).subarray(size(f) > was[i]! ? was[i]! : 0).toString("utf8").slice(-20_000) : "")).join("\n");
  const line = () => {
    let said = text();
    if (!said.trim() && io.probe.platform === "linux") said = io.run("journalctl", ["--user", "-u", serviceState(role, io).unit, "--since", `@${since}`, "-o", "cat", "-n", "50"]).stdout ?? "";
    const lines = said.split("\n").map((l) => l.trim()).filter(Boolean);
    const line = lines.findLast((l) => /error|couldn't|can't|cannot/i.test(l) && !/^at /.test(l)) ?? lines.at(-1);
    return line?.replace(/^\d{4}-\d\d-\d\d[T ][\d:.]+Z?\s*/, "").replace(/^error: \w+ couldn't start: /, "").slice(0, 300);
  };
  return { text, line };
}

/**
 * Puts another database in place of the coordinator's: the copy made before a newer version changed it (db.ts), or the
 * newer one again. The one that was there is kept beside it, under the name returned: jobs recorded in it are only
 * there. Only while the coordinator is stopped. When it can't be done, everything is where it was.
 */
function swapDatabase(data: string, from: string): string {
  const db = path.join(data, "db", "maison.db");
  const aside = `${db}.rolled-back-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const parts = (f: string, all: string[]) => all.filter((x) => fs.existsSync(f + x));
  const moved: string[] = [];
  const placed: string[] = [];
  try {
    const fresh = parts(from, ["-wal", ""]);
    for (const x of fresh) fs.copyFileSync(from + x, `${db}.back${x}`);
    for (const x of parts(db, ["", "-wal", "-shm"])) {
      renameRetrying(db + x, aside + x, undefined, true);
      moved.push(x);
    }
    for (const x of fresh) {
      renameRetrying(`${db}.back${x}`, db + x);
      placed.push(x);
    }
  } catch (e: any) {
    for (const x of placed) fs.rmSync(db + x, { force: true }); // its -wal beside the other database would damage that
    for (const x of moved) renameRetrying(aside + x, db + x, undefined, true);
    for (const x of ["", "-wal"]) fs.rmSync(`${db}.back${x}`, { force: true });
    throw cant(`the other version of the database couldn't be put in place: ${e.message}`);
  }
  return aside;
}
/** The copy to put back before `target` can open the database, when there is one. */
async function databaseToRestore(target: string, data: string): Promise<string | undefined> {
  const knows = { ...SCHEMAS_BEFORE_MANIFEST, ...(verifyTree(target).schemas ?? {}) }.database!;
  const file = path.join(data, "db", "maison.db");
  const have = await databaseSchema(file);
  const copy = `${file}.v${knows}.bak`;
  return have !== undefined && have > knows && fs.existsSync(copy) ? copy : undefined;
}

export async function update(o: UpdateOptions, io: Io, client?: Client): Promise<UpdateResult> {
  const data = o.data ?? defaultData(io);
  if (!o.service) return await change(o, data, io, client);
  const id = o.rollback ? "back" : o.ref!;
  try {
    const r = await change(o, data, io, undefined);
    writeUpdateResult(data, { id, ok: true, at: Date.now() });
    return r;
  } catch (e: any) {
    writeUpdateResult(data, { id, ok: false, reason: e.reason ?? String(e.message), ...(e.line ? { line: e.line } : {}), at: Date.now() });
    throw e;
  } finally {
    if (o.archive) fs.rmSync(o.archive, { force: true });
  }
}

async function change(o: UpdateOptions, data: string, io: Io, client: Client | undefined): Promise<UpdateResult> {
  const layout = layoutOf(o.tree ?? releaseRoot());
  if (layout.kind === "checkout") throw cant("this maison runs from a git checkout: update it with git, as docs/checkout.md in it says");
  const base = layout.base;
  /** What the services run, whatever the version. */
  const root = layout.kind === "package" ? layout.tree : layout.current;
  if (!root) throw cant(`${layout.tree} isn't behind a current link, so an update would leave the services on it. Run maison setup service once, from this version: it makes ${path.join(base, "current")}, and the services run through it.`);
  const roles = installedRoles(io);
  if (o.service && !roles.length) throw cant("Maison doesn't run as a service on this machine");
  for (const r of roles)
    if (runsFrom(r, root, data, io) === false) throw cant(`the ${r} service runs another Maison, not ${root}. Run maison setup service --role ${r} once, from this version.`);
  const previous = layout.kind === "package" ? layout.now : fs.realpathSync(root);
  const nameOf = (dir: string) => {
    if (layout.kind !== "package" || dir !== layout.tree) return path.basename(dir);
    const m = verifyTree(dir);
    return `maison-${m.version}-${short(m.commit)}`;
  };
  const from = nameOf(previous);

  let target: string;
  let rel: { id: string; commit: string };
  if (o.rollback) {
    let prev = "";
    try {
      prev = fs.readFileSync(previousFile(base), "utf8").trim();
    } catch {}
    // Another package was installed since: what ran before that isn't the version before this one.
    if (layout.kind === "package" && previous === layout.tree && packageOf(base)?.builtAt !== builtAt(layout.tree)) prev = "";
    target = prev === INSTALLED && layout.kind === "package" ? layout.tree : path.join(base, prev);
    if (!prev || !fs.existsSync(target) || target === previous) throw cant("there is no earlier version to go back to");
    const m = verifyTree(target);
    rel = { id: nameOf(target).replace(/^maison-/, ""), commit: m.commit };
  } else {
    let pick: Pick<Release, "id" | "version" | "commit" | "tag">;
    let fetchTo: (dir: string) => Promise<string>;
    if (o.archive) {
      const [, version, commit] = /^(\d+\.\d+\.\d+)-([0-9a-f]{7})$/.exec(o.ref ?? "") ?? [];
      if (!version) throw cant("--archive needs the release's id");
      pick = { id: o.ref!, version, commit: commit! };
      fetchTo = async () => o.archive!;
    } else {
      client ??= clientFor(data);
      const c = client;
      const r = await c.get("/api/releases");
      if (r.status === 401 || r.status === 403) throw cant(`the coordinator refused this machine's key (${r.status}). maison whoami says which key this is.`);
      if (r.status !== 200) throw cant(`the coordinator answered ${r.status} for its releases: ${r.body.toString("utf8").slice(0, 200)}`);
      const v = JSON.parse(r.body.toString("utf8"));
      const found = pickRelease(v.releases ?? [], o.ref, v.coordinator?.commit);
      pick = found;
      fetchTo = (dir) => download(found, dir, c, io);
    }
    rel = pick;
    const running = verifyTree(previous);
    if (`${running.version}-${short(running.commit)}` === pick.id) {
      io.say(`already on ${pick.id}`);
      return { from, to: from, commit: pick.commit, services: roles, changed: false };
    }
    if (o.check) {
      io.say(`would update ${from} to ${pick.id}${pick.tag ? ` (${pick.tag})` : ""} and restart ${roles.join(" and ") || "no service"}`);
      return { from, to: `maison-${pick.id}`, commit: pick.commit, services: roles, changed: false };
    }
    fs.mkdirSync(base, { recursive: true });
    target = await unpack(pick, base, fetchTo, io);
  }
  const to = nameOf(target);
  if (o.check) {
    io.say(`would go back from ${from} to ${to} and restart ${roles.join(" and ") || "no service"}`);
    return { from, to, commit: rel.commit, services: roles, changed: false };
  }
  // Going back to a version that can't read this machine's data would leave its services unable to start.
  const older = o.restoreDatabase ? await databaseToRestore(target, data) : undefined;
  const why = older === undefined ? await downgradeProblem(target, data) : undefined;
  if (why) throw cant(why);
  const nodeV = process.versions.node;
  const needs = verifyTree(target).nodeMin;
  if (!nodeSupported(nodeV) || (needs && newerNode(needs, nodeV))) throw cant(`this machine has Node ${nodeV}, which is too old for ${to}${needs ? `: it needs ${needs} or newer` : ""}. Install a newer Node first`);

  // The installed Maison came from its package, which another program may still be reading: it is never written to.
  if (target !== (layout.kind === "package" ? layout.tree : undefined) && !o.rollback) fs.copyFileSync(path.join(previous, "manifest.json"), path.join(target, "previous.json"));
  const remember = (dir: string) => fs.writeFileSync(previousFile(base), `${layout.kind === "package" && dir === layout.tree ? INSTALLED : path.basename(dir)}\n`);
  const before = fs.existsSync(previousFile(base)) ? fs.readFileSync(previousFile(base)) : undefined;
  useVersion(layout, target);
  remember(previous);
  io.say(`now ${to} (was ${from})`);
  logDeploy(data, `update ${from} -> ${to}`);

  // A version from before the indicator followed updates can't do this itself.
  const indicatorBack = async () => {
    if (io.indicator) await indicatorFollow({ ...io.indicator, ...indicatorRoots() }).catch((e) => io.say(`the indicator stayed on the other version: ${e.message}`));
  };
  const timeout = o.timeoutSec ?? (o.service ? 180 : 300);
  let failed: { message: string; role?: Role; line?: string } | undefined;
  if (roles.length && !o.service) client ??= clientFor(data);
  let newer: string | undefined;
  for (const r of roles) {
    const since = Date.now();
    const tail = logTail(r, data, io);
    try {
      await restart(r, data, io, r === "coordinator" && older !== undefined ? () => void (newer = swapDatabase(data, older)) : undefined);
    } catch (e: any) {
      failed = { message: e.message, role: r };
      break;
    }
    io.say(`restarted the ${r}; waiting for it to run ${short(rel.commit)}`);
    const w = await runsCommit(r, rel.commit, data, client, since, timeout, o.pollSec, tail.text);
    if (!w.ok) {
      failed = { message: `the ${r} didn't come up on ${short(rel.commit)}${w.gaveUp ? "" : ` within ${timeout} s`} (${w.last})`, role: r, line: tail.line() };
      break;
    }
    io.say(w.last);
  }
  if (failed) {
    // Back to the version that ran, and its services restarted on it.
    useVersion(layout, previous);
    // Going back still means the version before this one, not the one that just failed.
    if (before) fs.writeFileSync(previousFile(base), before);
    else fs.rmSync(previousFile(base), { force: true });
    logDeploy(data, `rolled back to ${from}: ${failed.message}`);
    // The version that didn't start may have changed the database already; the one before it can't open that.
    let aside: string | undefined;
    // Going back put the older one in place, and the version that runs again gets its own.
    const undo = newer ?? (roles.includes("coordinator") ? await databaseToRestore(previous, data).catch(() => undefined) : undefined);
    for (const r of roles)
      try {
        await restart(r, data, io, r === "coordinator" && undo !== undefined ? () => void (aside = swapDatabase(data, undo)) : undefined);
      } catch (e: any) {
        io.say(`restarting the ${r} after going back failed too: ${e.message}`);
      }
    await indicatorBack();
    let jobs = "";
    if (aside) jobs = newer ? `. The job database is the newer one again; jobs recorded in between are only in ${aside}` : `. The job database is the one from before the update too; jobs recorded since are only in ${aside}`;
    else if (newer) jobs = `. The job database is still the older one; the newer one, with the jobs since, is ${newer}`;
    throw Object.assign(new SetupError(`ROLLED BACK to ${from}: ${failed.message}${jobs}`, EXIT.failed), {
      reason: failed.line ? `Maison's ${failed.role} didn't start.` : `Maison's ${failed.role} didn't start within ${timeout >= 120 ? `${Math.round(timeout / 60)} minutes` : `${timeout} seconds`}.`,
      line: failed.line,
    });
  }
  if (o.rollback) await indicatorBack();
  // Keep the version in use, the one before and one more; older ones go.
  const keep = Math.max(2, o.keep ?? 3);
  const kept = new Set([target, previous].map((d) => fs.realpathSync(d)));
  for (const v of versionsIn(base)) {
    const d = fs.realpathSync(v.dir); // the folder may be reached through a link
    if (kept.has(d)) continue;
    if (kept.size < keep) {
      kept.add(d);
      continue;
    }
    try {
      // Moved first: that fails as a whole when a program still runs from it, as it can on Windows.
      fs.renameSync(d, `${d}.old`);
      fs.rmSync(`${d}.old`, { recursive: true, force: true });
      io.say(`removed the old version ${path.basename(d)}`);
    } catch (e: any) {
      // The next update tries again.
      io.say(`${path.basename(d)} couldn't be removed: ${e.message}`);
    }
  }
  logDeploy(data, `running ${to} (${short(rel.commit)})`);
  return { from, to, commit: rel.commit, services: roles, changed: true };
}

const newerNode = (a: string, b: string) => {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 3; i++) if (x![i] !== y![i]) return (x![i] ?? 0) > (y![i] ?? 0);
  return false;
};

/** The line canary-deploy.sh looks for. */
export const okLine = (r: UpdateResult) => `OK: ${r.services.length === 1 && r.services[0] === "coordinator" ? "coordinator" : "maison"} ${short(r.commit)} running`;

