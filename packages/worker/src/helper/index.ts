#!/usr/bin/env node
// maison-helper: the per-user helper. See packages/shared/src/helper.ts and docs/helper.md.
//
//   maison-helper init [--url URL] [--join CODE] [--machine WORKER]   write helper.json (features all off)
//   maison-helper run                                                 the supervisor (what the login item starts)
//   maison-helper serve                                               the helper itself (run starts it)
//   maison-helper install [--name N] [--dry-run]                      start at sign-in (login item / task / unit)
//   maison-helper uninstall [--name N]
//   maison-helper status [--name N] [--json]
//   maison-helper hooks install|remove [--settings FILE]                Claude Code's hooks report its live state
//   maison-helper hook                                                (what those hooks run; never fails the agent)
// Managed sessions: agents started from the dashboard run here (features.agentStart); see managed.ts.
import "@maison/shared/node-check"; // first: an old Node gets a plain sentence
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import dnsCb from "node:dns";
import { checkedPool } from "@maison/shared";
import { canCapture, shoot } from "./screenshots.js";
import { NotNow, OpenApp } from "./apps.js";
import { openDesk } from "./desk-programs.js";
import { pickProgram } from "../helpertool.js";
import { removeTree } from "../git.js";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import WebSocket from "ws";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { ManagedSessions, type ManagedSession, type StartBody } from "./managed.js";
import { listProjects } from "./projects.js";
import { probeAgents } from "../agent.js";
import {
  buildInfo,
  stopChild,
  C2H,
  discoverCoordinator,
  ensureTrusted,
  HELPER_FEATURES,
  HELPER_PROTOCOL,
  HELPER_SCHEMA_VERSION,
  helperHome,
  homePaths,
  loadHelperConfig,
  localWorkerId,
  PinMismatch,
  readJsonFile,
  resolveCoordinatorUrl,
  trustCoordinatorCa,
  verifiableUrl,
  writeSecretJson,
  type AppResult,
  type H2C,
  insideFolder,
  parseStep,
  type HelperConfigFile,
  type HelperFeatureView, askToPair, pollPairing, redeemCode, type CoordinatorTrust, type PairingKept, type AgentName } from "@maison/shared";
import { alive, Services } from "./services.js";
import { SessionWatcher } from "./sessions.js";
import http from "node:http";
import { applyPlan, installedState, installPlan, removePlan, stableNode } from "./install.js";
import { appendCapped, LOG_CAPS, launchdLabel, legacyLaunchdLabel, installedRoot, standInFor } from "@maison/shared";

import { programCheck, commandHelp } from "@maison/shared/help";
import { commandDef } from "@maison/shared/commands";

// --help, --version and a mistyped command are answered before anything else: nothing starts by mistake.
{
  const early = programCheck("helper", process.argv.slice(2).filter((a, i, all) => a !== "--home" && all[i - 1] !== "--home"));
  if (early) {
    (early.code ? console.error : console.log)(early.text);
    process.exit(early.code);
  }
}

dnsCb.setDefaultResultOrder("ipv4first");
// --home and --url (what the login item passes) work like MAISON_HELPER_HOME and MAISON_URL, and reach `serve` too.
{
  const a = process.argv;
  const i = a.indexOf("--home");
  if (i > 0 && a[i + 1]) process.env.MAISON_HELPER_HOME = a[i + 1];
  const u = a.indexOf("--url");
  if (u > 0 && a[u + 1] && a[2] !== "init") process.env.MAISON_URL = a[u + 1];
}
/** How this helper starts itself: this Node with its own script, or the installed lib/helper.mjs, whatever the version. */
const SELF_EXE = process.execPath;
const SELF = installedRoot() ? path.join(installedRoot()!, "lib", "helper.mjs") : fileURLToPath(import.meta.url);
const SELF_ARGS = [SELF];
/** The build this helper runs from: when it changes on disk (an update or rollback), `run` restarts it. */
const buildFile = () => {
  const root = installedRoot();
  return process.env.MAISON_HELPER_BUILD_INFO ?? (root ? path.join(standInFor(root) ?? root, "manifest.json") : path.resolve(path.dirname(SELF), "../../../shared/dist/build-info.json"));
};
const HOME = helperHome();
const CONFIG = path.join(HOME, "helper.json");
const LOG_FILE = path.join(HOME, "logs", "helper.log");
/** The supervisor's pid, so uninstall can stop it where the OS doesn't (ending a Windows task leaves node running). */
const PID_FILE = path.join(HOME, "helper.pid");
const DEFAULT_NAME = process.platform === "darwin" ? launchdLabel("helper") : process.platform === "win32" ? "Maison helper" : "maison-helper";
/** The label an older helper has on macOS: install and uninstall remove it too. */
const LEGACY_NAME = process.platform === "darwin" && !process.argv.includes("--name") ? legacyLaunchdLabel("helper") : undefined;

const argv = process.argv.slice(2);
const flag = (n: string) => {
  const i = argv.indexOf(n);
  return i >= 0 ? argv[i + 1] : undefined;
};
const has = (n: string) => argv.includes(n);
const stamp = () => new Date().toISOString().replace("T", " ").slice(0, 19);
const say = (m: string) => console.log(`${stamp()} ${m}`);

// ---------------------------------------------------------------------------------------------------------------
function readCfg(): HelperConfigFile {
  const r = loadHelperConfig(CONFIG);
  for (const n of r.notes) say(n);
  return r.data ?? {};
}
function writeCfg(c: HelperConfigFile) {
  fs.mkdirSync(HOME, { recursive: true });
  writeSecretJson(CONFIG, { ...c, schemaVersion: HELPER_SCHEMA_VERSION });
}

/** The worker.json of this machine's worker, if this user can read it (for the default machine name and address). */
function localWorkerFile(): string | undefined {
  const f = path.join(homePaths().config, "worker.json");
  return fs.existsSync(f) ? f : undefined;
}
function machineName(c: HelperConfigFile): string {
  const wf = localWorkerFile();
  return c.machine ?? (wf && localWorkerId(wf)) ?? os.hostname().replace(/\.local$/, "").split(".")[0];
}
function userName(): string {
  try {
    return os.userInfo().username;
  } catch {
    return process.env.USERNAME ?? process.env.USER ?? "user";
  }
}
const safeId = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 64) || "helper";

// ---------------------------------------------------------------------------------------------------------------
async function cmdInit() {
  const c = fs.existsSync(CONFIG) ? readCfg() : {};
  const url = flag("--url");
  if (url) c.coordinatorUrl = url;
  if (flag("--machine")) c.machine = flag("--machine");
  if (flag("--id")) c.helperId = flag("--id");
  c.features ??= { services: { enabled: false, allow: {} }, agentSessions: { enabled: false }, screenshots: { enabled: false } };
  const code = flag("--join");
  if (code) {
    if (flag("--fingerprint")) Object.assign(c, { coordinatorPin: flag("--fingerprint"), coordinatorCa: undefined });
    const base = await coordinatorBase(c, true);
    const b = await redeemCode({ base, ca: c.coordinatorCa, pin: c.coordinatorPin }, { code, workerId: helperIdOf(c), kind: "helper", machine: machineName(c) });
    Object.assign(c, { key: b.key }, b.trust);
    delete c.pairingSecret;
    delete c.pairingNonce;
    say("joined: this helper's own key is saved in helper.json");
  }
  writeCfg(c);
  say(`wrote ${CONFIG} (features are off until you turn them on there)`);
}

function helperIdOf(c: HelperConfigFile) {
  return c.helperId ?? safeId(`${machineName(c)}-${userName()}`);
}

async function coordinatorBase(c: HelperConfigFile, secret = !!c.key): Promise<string> {
  let url = c.coordinatorUrl ?? process.env.MAISON_URL;
  if (!url) {
    const wf = localWorkerFile();
    const w = wf ? readJsonFile<{ coordinatorUrl?: string } & CoordinatorTrust>(wf) : undefined;
    url = w?.coordinatorUrl;
    // The pool this machine's worker joined: with its pin, not the first key that answers.
    if (w?.coordinatorPin && !c.coordinatorPin) Object.assign(c, { coordinatorPin: w.coordinatorPin, coordinatorCa: w.coordinatorCa });
  }
  if (!url) {
    say("looking for the coordinator on the LAN (mDNS)...");
    url = await discoverCoordinator(10_000);
    if (!url) throw new Error("no coordinator found (set coordinatorUrl in helper.json, or MAISON_URL)");
    // Anyone on the network can answer: without a pin to check it against, it gets no key and no code.
    if (secret && !c.coordinatorPin) throw new Error(`a coordinator answered at ${url}, but nothing here says it is your pool, so nothing was sent to it; if it is, run maison helper init --url ${url}`);
  }
  url = await resolveCoordinatorUrl(url, say, { pin: c.coordinatorPin });
  if (c.coordinatorPin) url = await verifiableUrl(url.replace(/^http:/, "https:"), c);
  let base = url.replace(/\/+$/, "");
  // An http address of a pool that has HTTPS: its key first, before this helper's key or a code goes there.
  if (secret && !c.coordinatorPin && base.startsWith("http:")) base = (await checkedPool(base)).base;
  const changed = await ensureTrusted(base, c, say);
  if (changed) {
    Object.assign(c, changed);
    const f = readCfg();
    writeCfg({ ...f, ...changed });
  }
  return base;
}

// ---------------------------------------------------------------------------------------------------------------
/** The helper itself: one socket to the coordinator, reconnecting; answers only for what helper.json allows. */
async function cmdServe() {
  let cfg = readCfg();
  const reload = () => {
    try {
      cfg = readCfg();
    } catch (e: any) {
      say(`helper.json: ${e.message} (keeping the previous settings)`);
    }
  };
  // helper.json changes take effect without a restart (and are reported to the coordinator).
  let reloadTimer: NodeJS.Timeout | undefined;
  try {
    fs.watch(HOME, (_e, f) => {
      if (f !== "helper.json") return;
      clearTimeout(reloadTimer);
      reloadTimer = setTimeout(() => {
        const had = picturesOn();
        reload();
        say("helper.json changed; settings reloaded");
        if (ws?.readyState === WebSocket.OPEN) void hello(ws);
        if (!startOn()) managed.stopAll("managed sessions were turned off in helper.json");
        void probeStartable().catch((e) => say(`agents: ${e.message}`));
        if (openApp && !appsOn()) void closeApp("opening apps was turned off on this machine");
        if (!picturesOn()) shotProbe = undefined;
        else if (!had) void testShots(true);
      }, 300);
    });
  } catch {}
  const services = new Services(
    HOME,
    () => (cfg.features?.services?.enabled ? (cfg.features.services.allow ?? {}) : {}),
    () => cfg.features?.services?.folders,
    say,
  );
  // Agent sessions: only when turned on, only the opted-in project folders.
  const sessionsOn = () => !!cfg.features?.agentSessions?.enabled;
  const watcher = new SessionWatcher({
    stores: () => cfg.features?.agentSessions?.stores ?? {},
    folders: () => (sessionsOn() ? (cfg.features?.agentSessions?.folders ?? []) : []),
    days: () => cfg.features?.agentSessions?.days,
    log: say,
  });
  let lastSessions = "";
  const pushSessions = (force = false) => {
    if (greeted?.readyState !== WebSocket.OPEN) return;
    let list: ReturnType<SessionWatcher["scan"]> = [];
    try {
      list = sessionsOn() ? watcher.scan() : [];
    } catch (e: any) {
      say(`sessions: ${e.message}`);
    }
    const j = JSON.stringify(list);
    if (!force && j === lastSessions) return;
    lastSessions = j;
    greeted.send(JSON.stringify({ type: "sessions", sessions: list } satisfies H2C));
  };
  setInterval(() => pushSessions(), 2000).unref();
  // Claude Code's hooks (installed by the user: maison-helper hooks install) post here; localhost only, and they
  // can only mark a session's state.
  const hookServer = http.createServer((req, res) => {
    if (req.method !== "POST" || req.url !== "/hook") return void res.writeHead(404).end();
    let body = "";
    req.on("data", (d) => {
      body += d;
      if (body.length > 65_536) req.destroy();
    });
    req.on("end", () => {
      let okd = false;
      try {
        okd = watcher.hook(JSON.parse(body));
      } catch {}
      res.writeHead(okd ? 204 : 400).end();
      if (okd) pushSessions();
    });
  });
  hookServer.listen(0, "127.0.0.1", () => {
    const a = hookServer.address();
    if (a && typeof a === "object") fs.writeFileSync(path.join(HOME, "hooks.port"), String(a.port));
  });
  hookServer.unref();

  // Managed sessions: started on request, as this user, in snapshots under HOME/msessions.
  const startOn = () => !!cfg.features?.agentStart?.enabled;
  let currentBase: string | undefined;
  const sentSeq = new Map<string, number>();
  let pushTimer: NodeJS.Timeout | undefined;
  const pushManaged = (s: ManagedSession, all = false) => {
    if (greeted?.readyState !== WebSocket.OPEN) return;
    const from = all ? -1 : (sentSeq.get(s.state.id) ?? -1);
    const events = s.events.filter((e) => e.seq > from).slice(-500);
    if (events.length) sentSeq.set(s.state.id, events[events.length - 1].seq);
    greeted.send(JSON.stringify({ type: "msession", session: s.state, events } satisfies H2C));
  };
  const dirty = new Set<ManagedSession>();
  const managed = new ManagedSessions({
    home: HOME,
    folders: () => (startOn() ? (cfg.features?.agentStart?.folders ?? []) : []),
    approvalTimeoutSec: () => cfg.features?.agentStart?.approvalTimeoutSec ?? 300,
    maxSessions: () => cfg.features?.agentStart?.maxSessions ?? 3,
    log: say,
    changed: (s) => {
      dirty.add(s);
      if (pushTimer) return;
      pushTimer = setTimeout(() => {
        pushTimer = undefined;
        for (const d of dirty) pushManaged(d);
        dirty.clear();
      }, 150);
    },
    fetchBundle: async (b, file) => {
      if (!currentBase) throw new Error("not connected to the coordinator");
      const r = await fetch(`${currentBase}/api/bundles/${b.id}/fetch`, { method: "POST", headers: { "content-type": "application/json", ...(cfg.key ? { authorization: `Bearer ${cfg.key}` } : {}) }, body: JSON.stringify({ haves: [] }) });
      if (r.status !== 200 || !r.body) throw new Error(`the push ${b.id}: HTTP ${r.status} ${(await r.text().catch(() => "")).slice(0, 200)}`);
      await pipeline(Readable.fromWeb(r.body as any), fs.createWriteStream(file));
    },
  });
  /** End, and say first why the sessions here end. */
  const bye = (why: string) => {
    const any = managed.running().length;
    managed.stopAll(why);
    void closeApp(why).finally(() => setTimeout(() => process.exit(0), any ? 1000 : 100));
    setTimeout(() => process.exit(0), 10_000).unref(); // (an app that can't be closed)
  };
  process.on("SIGTERM", () => bye("Maison was updated or stopped on this machine"));
  process.on("message", (m) => m === "updated" && bye("Maison was updated on this machine")); // from the supervisor; Windows has no SIGTERM
  void managed.tidy();
  setInterval(() => void managed.tidy(), 86_400_000).unref();
  // Which agents can be started here: found, a real version, signed in (as this user).
  let startable: { agents: { agent: AgentName; version: string }[]; notes: { agent: string; why: string }[]; withoutAuth?: boolean; projects?: string[] } = { agents: [], notes: [] };
  // On a coordinator that asks no one for a key, anyone who reaches it could start an agent on this user's
  // sign-in; refused unless the user opted in here.
  // "keys are required" is believed only from a coordinator this helper checked (HTTPS, its pinned key); over
  // plain HTTP anyone on the network could answer as the coordinator and say so.
  let coordinatorAuth: boolean | undefined;
  let authUnverified = false;
  /** The coordinator has said whether it asks for keys. */
  let welcomed = false;
  const authBlock = () =>
    coordinatorAuth === true || cfg.features?.agentStart?.allowWithoutAuth
      ? undefined
      : authUnverified
        ? "the coordinator says it requires keys, but this helper reaches it over plain HTTP without its pinned key, so anyone on the network could say that; it starts no agent until it connects over HTTPS (join or pair with the coordinator's HTTPS address), unless its user sets agentStart.allowWithoutAuth: true in helper.json"
        : "the coordinator runs without keys (requireAuth false, until the pool switches over to keys), so anyone who can reach it could start an agent on this user's sign-in; this helper starts none until then, unless its user sets agentStart.allowWithoutAuth: true in helper.json";
  const clis = new Map<string, string>();
  const probeStartable = async () => {
    if (!startOn()) {
      startable = { agents: [], notes: [] };
      clis.clear();
    } else {
      const p = await probeAgents(cfg.features?.agentStart?.agents ?? {}, { asUser: true });
      clis.clear();
      const blocked = authBlock();
      if (!blocked) for (const a of p.agents) clis.set(a.name, a.path);
      startable = blocked
        ? { agents: [], notes: [...p.agents.map((a) => ({ agent: a.name, why: blocked })), ...Object.entries(p.why).map(([agent, why]) => ({ agent, why: why! }))] }
        : { agents: p.agents.map((a) => ({ agent: a.name, version: a.version })), notes: Object.entries(p.why).map(([agent, why]) => ({ agent, why: why! })), ...(coordinatorAuth !== true ? { withoutAuth: true } : {}) };
      if (blocked) say(`agentStart: ${blocked}`);
      else if (coordinatorAuth !== true) say("agentStart: starting agents although the coordinator runs without keys (agentStart.allowWithoutAuth)");
      for (const n of p.notes) say(n);
      startable.projects = await listProjects(cfg.features?.agentStart?.folders ?? []);
    }
    if (greeted?.readyState === WebSocket.OPEN) greeted.send(JSON.stringify({ type: "startable", startable } satisfies H2C));
  };

  // A repository cloned or removed meanwhile.
  setInterval(async () => {
    if (!startOn() || !startable.projects) return;
    const projects = await listProjects(cfg.features?.agentStart?.folders ?? []);
    if (projects.join("\n") === startable.projects?.join("\n")) return;
    startable.projects = projects;
    if (greeted?.readyState === WebSocket.OPEN) greeted.send(JSON.stringify({ type: "startable", startable } satisfies H2C));
  }, 5 * 60_000).unref();

  const BUILD = buildInfo();
  let ws: WebSocket | undefined;
  /** The connection that hello went out on: the coordinator hangs up on one that says anything else first. */
  let greeted: WebSocket | undefined;
  let backoff = 1000;
  let lastServices = "";

  // Screenshots: whether pictures can be taken here, reported with the features. Finding out opens no window. A no
  // is asked again every minute: a permission is given, or a locked screen opened, without anyone telling the helper.
  let shotProbe: HelperFeatureView["probe"];
  let shotTesting = false;
  const appsOn = () => !!cfg.features?.apps?.enabled;
  const picturesOn = () => !!cfg.features?.screenshots?.enabled || appsOn();
  async function testShots(ask = false) {
    if (!picturesOn() || shotTesting) return;
    shotTesting = true;
    const before = shotProbe;
    try {
      const r = await canCapture(ask);
      shotProbe = { ok: r.ok, detail: r.ok ? "pictures of windows can be taken" : r.error.slice(0, 500), ...(r.ok ? { how: r.how } : {}), at: Date.now() };
    } finally {
      shotTesting = false;
    }
    if (before?.ok === shotProbe.ok && before.detail === shotProbe.detail) return;
    say(`screenshots: ${shotProbe.ok ? "ok" : "REFUSED"}: ${shotProbe.detail}`);
    if (greeted?.readyState === WebSocket.OPEN) greeted.send(JSON.stringify({ type: "features", features: features() } satisfies H2C));
  }
  setInterval(() => void (shotProbe?.ok === false && testShots()), 60_000).unref();
  // Programs sent for screenshots, one folder each while it runs: what is there now is from before a restart.
  const shotsDir = path.join(HOME, "shots");
  // (Not waited for: on Windows one that a program still uses is tried for some seconds.)
  for (const n of fs.existsSync(shotsDir) ? fs.readdirSync(shotsDir) : []) void removeTree(path.join(shotsDir, n)).catch((e) => say(`screenshots: ${e.message}`));
  /** A program sent with a job: its folder's files fetched from the coordinator into `dir`. Returns the program's path. */
  async function fetchSent(manifest: string, choose: (sent: string[]) => string, dir: string, stop: () => void = () => {}): Promise<string> {
    if (!currentBase) throw new Error("not connected to the coordinator");
    const auth = cfg.key ? { authorization: `Bearer ${cfg.key}` } : undefined;
    const r = await fetch(`${currentBase}/api/assets/manifests/${manifest}`, { headers: auth });
    if (r.status !== 200) throw new Error(`the job's files: HTTP ${r.status}`);
    const files = ((await r.json()) as { files: { path: string; sha256: string; size: number; mode?: number }[] }).files;
    const rel = choose(files.map((f) => f.path));
    // (A Mac app needs its whole folder, not only the one with its program.)
    const top = /^.*\.app\/(?=Contents\/MacOS\/[^/]+$)/.exec(rel)?.[0] ?? (rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/") + 1) : "");
    const mine = files.filter((f) => f.path.startsWith(top));
    if (!mine.some((f) => f.path === rel)) throw new Error(`${rel} is not among the files sent`);
    for (const f of mine) {
      stop();
      const dest = path.join(dir, ...f.path.split("/"));
      if (!path.resolve(dest).startsWith(path.resolve(dir) + path.sep)) throw new Error(`a file outside its folder: ${f.path}`);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const b = await fetch(`${currentBase}/api/assets/blobs/${f.sha256}`, { headers: auth });
      if (b.status !== 200 || !b.body) throw new Error(`${f.path}: HTTP ${b.status}`);
      await pipeline(Readable.fromWeb(b.body as any), fs.createWriteStream(dest));
      if (process.platform !== "win32") fs.chmodSync(dest, (f.mode ?? 0o644) | (f.path === rel ? 0o700 : 0));
    }
    return path.join(dir, ...rel.split("/"));
  }
  const inFolders = (program: string, folders: string[] = []) => path.isAbsolute(program) && folders.some((d) => path.resolve(d) !== path.resolve(program) && insideFolder(program, d));

  // An app that stays open (apps.ts). One at a time: a machine has one screen. It's closed when the connection to the
  // pool ends, whatever ended it.
  type Opened = { jobId: string; sock: WebSocket; app?: OpenApp; closing?: string; closed: Promise<void> };
  let openApp: Opened | undefined;
  /** Says so when it couldn't be. */
  async function closeApp(why: string, jobId = openApp?.jobId): Promise<string | undefined> {
    const a = openApp;
    if (!a || a.jobId !== jobId) return undefined;
    a.closing ??= why;
    const failed = await a.app?.close(why);
    await a.closed;
    return failed;
  }
  async function sendPicture(jobId: string, n: number, png: Buffer, full: boolean) {
    const r = await fetch(`${currentBase}/api/jobs/${jobId}/picture?n=${n}${full ? "&full=1" : ""}`, { method: "POST", headers: { authorization: `Bearer ${cfg.key}`, "content-type": "application/octet-stream" }, body: new Uint8Array(png) });
    if (r.status !== 200) throw new Error(`the picture wasn't kept: ${((await r.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${r.status}`}`);
  }
  async function startApp(sock: WebSocket, jobId: string, body: { program?: unknown; args?: unknown; manifest?: unknown }): Promise<AppResult> {
    const f = cfg.features?.apps;
    if (!f?.enabled) throw new Error("opening apps is turned off in the helper's settings (features.apps.enabled)");
    const cant = appsBlocked();
    if (cant) throw new Error(cant);
    if (openApp) throw new NotNow("an app is open there already");
    let closed!: () => void;
    const me: Opened = { jobId, sock, closed: new Promise<void>((r) => (closed = r)) };
    openApp = me;
    let dir: string | undefined;
    const tidy = async () => {
      // Free for the next app at once: Windows may hold the ended program's files for some seconds. (A restart clears up too.)
      if (openApp === me) openApp = undefined;
      if (dir) await removeTree(dir).catch((e) => say(`app: ${e.message}`));
      closed();
    };
    try {
      let program = String(body.program ?? "");
      const manifest = typeof body.manifest === "string" && body.manifest;
      const pick = (files: string[], name: string) => {
        const p = pickProgram(files, name);
        if (typeof p !== "string") throw new Error(p.why);
        return p;
      };
      const wanted = () => {
        if (me.closing) throw new NotNow(me.closing);
      };
      const fetched = async () => {
        fs.mkdirSync(shotsDir, { recursive: true });
        dir = fs.mkdtempSync(path.join(shotsDir, "app-"));
        return fetchSent(manifest as string, (sent) => pick(sent, program), dir, wanted);
      };
      if (manifest) {
        if (!f.sent) throw new Error("this helper opens only programs inside its folders (features.apps.sent is off)");
      } else if (process.platform === "darwin" && /\.app\/?$/.test(program) && inFolders(program, f.folders)) {
        const app = path.basename(program);
        const inside = path.join(program, "Contents", "MacOS");
        program = path.join(path.dirname(program), pick((fs.existsSync(inside) ? fs.readdirSync(inside) : []).map((n) => `${app}/Contents/MacOS/${n}`), app));
      } else if (!inFolders(program, f.folders)) throw new Error(`${program} is not inside the folders whose programs may be opened (${(f.folders ?? []).join(", ") || "none listed"})`);
      // MAISON_HELPER_DESK (tests): a stand-in for the desktop, so that no window is shown and no screen is read.
      const desk = process.env.MAISON_HELPER_DESK ? ((await import(pathToFileURL(process.env.MAISON_HELPER_DESK).href)) as { openDesk: typeof openDesk }).openDesk() : openDesk();
      const pictures: AppResult["pictures"] = [];
      const app = await OpenApp.open({
        program: manifest ? fetched : program,
        args: Array.isArray(body.args) ? body.args.map(String) : [],
        desk,
        cancelled: () => me.closing,
        picture: async ({ full, small, ...p }) => {
          await sendPicture(jobId, p.n, small, false);
          await sendPicture(jobId, p.n, full, true);
          if (!me.app) pictures.push(p);
        },
        ended: (why, o) => {
          say(`app of ${jobId}: closed: ${why}`);
          void tidy();
          if (!me.closing && sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify({ type: "app", jobId, ended: why, ...o } satisfies H2C));
        },
      });
      me.app = app;
      say(`app of ${jobId}: ${program} is open`);
      if (me.closing) {
        await app.close(me.closing);
        throw new NotNow(me.closing);
      }
      return { pictures, printed: "" };
    } catch (e) {
      if (!me.app) await tidy();
      throw e;
    }
  }
  /** Why no app opens here at all, whatever is asked for. */
  const appsBlocked = () =>
    coordinatorAuth === true
      ? undefined
      : authUnverified
        ? "this helper can't check who the coordinator is (plain HTTP, no pinned key): connect it over HTTPS"
        : "the coordinator asks no one for a key, so anyone on the network could open programs";
  const appsProbe = (): HelperFeatureView["probe"] => {
    if (!welcomed) return undefined;
    const why = process.env.MAISON_HELPER_DESK || process.platform === "win32" || process.platform === "darwin" ? appsBlocked() : "Maison can't keep an app open on Linux yet";
    return why ? { ok: false, detail: why, at: Date.now() } : shotProbe;
  };

  async function takeShot(body: { program?: unknown; args?: unknown; manifest?: unknown; settleMs?: unknown }): Promise<{ ok: boolean; error?: string; text?: string }> {
    const f = cfg.features?.screenshots;
    if (!f?.enabled) return { ok: false, error: "screenshots are turned off in the helper's settings (features.screenshots.enabled)" };
    const program = String(body.program ?? "");
    const args = Array.isArray(body.args) ? body.args.map(String) : [];
    const settleMs = Math.max(0, Math.min(120_000, Number(body.settleMs) || 0));
    let exe = program;
    let dir: string | undefined;
    try {
      if (typeof body.manifest === "string" && body.manifest) {
        if (!f.sent) return { ok: false, error: "this helper runs only programs inside its folders (features.screenshots.sent is off)" };
        if (coordinatorAuth !== true && !f.allowWithoutAuth)
          return { ok: false, error: authUnverified ? "programs sent with a job don't run while this helper can't check the coordinator (plain HTTP, no pinned key): connect it over HTTPS (features.screenshots.allowWithoutAuth)" : "programs sent with a job don't run while the coordinator asks no one for a key (features.screenshots.allowWithoutAuth)" };
        fs.mkdirSync(shotsDir, { recursive: true });
        dir = fs.mkdtempSync(path.join(shotsDir, "run-"));
        exe = await fetchSent(body.manifest, () => program.replace(/\\/g, "/"), dir);
      } else {
        if (!inFolders(program, f.folders)) return { ok: false, error: `${program} is not inside the folders screenshots may start programs from (${(f.folders ?? []).join(", ") || "none listed"})` };
      }
      const r = await shoot(exe, args, { timeoutMs: (f.timeoutSec ?? 60) * 1000, settleMs, log: say });
      say(`screenshot of ${program}: ${r.ok ? `${r.png.length} bytes (${r.how})` : r.error}`);
      return r.ok ? { ok: true, text: r.png.toString("base64") } : { ok: false, error: r.error };
    } catch (e: any) {
      return { ok: false, error: String(e.message).slice(0, 500) };
    } finally {
      // Windows frees a stopped program's files a moment later; never let the clean-up fail the picture.
      if (dir) {
        try {
          fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        } catch (e: any) {
          say(`screenshot: could not remove ${dir} yet: ${e.message}`);
        }
      }
    }
  }
  void testShots();

  const features = (): HelperFeatureView[] =>
    HELPER_FEATURES.map((name) => {
      const f = (cfg.features as any)?.[name] as { enabled?: boolean; folders?: string[]; allow?: Record<string, unknown> } | undefined;
      return {
        name,
        enabled: !!f?.enabled,
        built: true, // kept on the wire for older readers: every feature is built
        ...(f?.folders ? { folders: f.folders } : {}),
        ...(name === "services" ? { items: f?.enabled ? Object.keys(f.allow ?? {}) : [] } : {}),
        // sent: only when it would run them now (a coordinator that asks for keys, or the user's opt-out of that).
        ...(name === "screenshots" && f?.enabled ? { ...(shotProbe ? { probe: shotProbe } : {}), ...((f as { sent?: boolean }).sent && (coordinatorAuth === true || (f as { allowWithoutAuth?: boolean }).allowWithoutAuth) ? { sent: true } : {}) } : {}),
        ...(name === "apps" && f?.enabled ? { ...(appsProbe() ? { probe: appsProbe() } : {}), ...((f as { sent?: boolean }).sent ? { sent: true } : {}) } : {}),
      };
    });

  async function hello(sock: WebSocket) {
    const list = await services.list();
    lastServices = JSON.stringify(list);
    const m: H2C = {
      type: "hello",
      protocol: HELPER_PROTOCOL,
      helperId: helperIdOf(cfg),
      machine: machineName(cfg),
      hostname: os.hostname(),
      user: userName(),
      os: `${process.platform} ${os.release()} ${process.arch}`,
      version: BUILD.version,
      commit: BUILD.commit,
      restarts: supervised(),
      features: features(),
      services: list,
      msessions: [...managed.all.keys()],
    };
    if (sock.readyState !== WebSocket.OPEN) return false;
    sock.send(JSON.stringify(m));
    greeted = sock;
    return true;
  }

  // Report service changes (one that died, one started by hand) every 15 s.
  setInterval(async () => {
    if (greeted?.readyState !== WebSocket.OPEN) return;
    const list = await services.list();
    const s = JSON.stringify(list);
    if (s !== lastServices) {
      lastServices = s;
      greeted.send(JSON.stringify({ type: "services", services: list } satisfies H2C));
    }
  }, 15_000).unref();

  /** Whether the program that started this one is the supervisor (cmdRun), of whatever version. */
  const supervised = () => {
    try {
      return Number(fs.readFileSync(PID_FILE, "utf8")) === process.ppid;
    } catch {
      return false;
    }
  };

  let pairing = false;
  async function pair(base: string, why: string) {
    if (pairing || cfg.pairing === false) return;
    pairing = true;
    try {
      let kept: PairingKept = { secret: cfg.pairingSecret, nonce: cfg.pairingNonce };
      let id: string | undefined;
      for (;;) {
        const pool = { base, ca: cfg.coordinatorCa, pin: cfg.coordinatorPin };
        try {
          if (!id) {
            const r = await askToPair(pool, { kind: "helper", workerId: helperIdOf(cfg), machine: machineName(cfg), hostname: os.hostname(), os: `${process.platform} ${os.release()} ${process.arch}` }, kept, (k) => {
              kept = k;
              writeCfg({ ...readCfg(), pairingSecret: k.secret, pairingNonce: k.nonce });
            });
            if (r.ok) {
              id = r.id;
              say(`${why}: asked to join; approve this helper at ${r.approveAt} (code ${r.code})`);
            } else say(`${why}: asking to join failed: HTTP ${r.status} ${r.error}`);
          } else {
            const b = await pollPairing(pool, id, kept.secret!);
            if (b.state === "approved" && b.key) {
              const f = readCfg();
              delete f.pairingSecret;
              delete f.pairingNonce;
              Object.assign(f, b.trust);
              writeCfg({ ...f, key: b.key });
              cfg = readCfg();
              if (cfg.coordinatorCa) trustCoordinatorCa(cfg.coordinatorCa);
              say("approved: this helper's own key is saved in helper.json; connecting");
              return;
            }
            if (b.state === "denied" || b.state === "unknown") id = undefined;
          }
        } catch (e: any) {
          say(`asking to join: ${e.message}`);
        }
        await new Promise((r) => setTimeout(r, 5000));
      }
    } finally {
      pairing = false;
    }
  }

  async function connect(): Promise<void> {
    let base: string;
    try {
      base = await coordinatorBase(cfg);
    } catch (e: any) {
      if (e instanceof PinMismatch) say(`REFUSING the coordinator: ${e.message}`);
      return retry(`cannot reach the coordinator: ${e.message}`);
    }
    const sock = new WebSocket(base.replace(/^http/, "ws") + "/helper", { headers: cfg.key ? { authorization: `Bearer ${cfg.key}` } : {}, handshakeTimeout: 10_000 });
    ws = sock;
    sock.on("unexpected-response", (_req, res) => {
      const code = res.statusCode;
      ws = undefined; // its close event must not schedule a second reconnect
      sock.terminate();
      if (code === 401 || code === 403) {
        say(`the coordinator refused this helper (HTTP ${code}: ${cfg.key ? "its key was revoked or is wrong" : "it has no key yet"})`);
        void pair(base, "no valid key").then(again);
      } else retry(`HTTP ${code}`);
    });
    sock.on("open", () => {
      backoff = 1000;
      say(`connected to ${base}/helper as ${helperIdOf(cfg)} for ${machineName(cfg)}`);
      currentBase = base;
      void hello(sock).then((said) => {
        if (!said) return;
        pushSessions(true);
        for (const m of managed.all.values()) pushManaged(m, true);
      });
    });
    sock.on("message", async (raw) => {
      let m: C2H;
      try {
        m = C2H.parse(JSON.parse(raw.toString()));
      } catch {
        return;
      }
      if (m.type === "welcome") {
        const before = coordinatorAuth;
        const pinned = !!currentBase?.startsWith("https:") && !!cfg.coordinatorPin;
        authUnverified = m.requireAuth === true && !pinned;
        coordinatorAuth = authUnverified ? undefined : m.requireAuth;
        const news = !welcomed || before !== coordinatorAuth;
        welcomed = true;
        if (news && picturesOn()) sock.send(JSON.stringify({ type: "features", features: features() } satisfies H2C));
        void probeStartable().catch((e) => say(`agents: ${e.message}`));
        return say(`welcomed by coordinator ${m.coordinatorVersion}${m.requireAuth === false ? " (it runs without keys)" : authUnverified ? " (it says it requires keys, which can't be checked over plain HTTP)" : ""}`);
      }
      if (m.type === "request" && m.action === "restart") {
        const ok = supervised();
        say(ok ? "restarting, as asked from the dashboard" : "asked to restart, but nothing would start it again");
        sock.send(JSON.stringify({ type: "result", id: m.id, ok, ...(ok ? {} : { error: "nothing would start it again" }) } satisfies H2C));
        if (!ok) return;
        return bye("Maison was restarted on this machine");
      }
      if (m.type === "request" && m.action === "session.read") {
        const i = m.name.indexOf("/");
        const r = !sessionsOn()
          ? { ok: false, error: "agent sessions are turned off in the helper's settings (features.agentSessions.enabled)" }
          : i <= 0
            ? { ok: false, error: "expected agent/sessionId" }
            : await watcher.read(m.name.slice(0, i), m.name.slice(i + 1), m.after ?? 0).catch((e: any) => ({ ok: false, error: e.message }) as { ok: boolean; error?: string });
        if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify({ type: "result", id: m.id, ...r } as H2C));
        return;
      }
      if (m.type === "request" && m.action.startsWith("msession.")) {
        const reply = (r: Partial<H2C & { type: "result" }>) => sock.readyState === WebSocket.OPEN && sock.send(JSON.stringify({ type: "result", id: m.id, ok: true, ...r } as H2C));
        try {
          if (!startOn()) throw new Error("managed sessions are turned off in the helper's settings (features.agentStart.enabled)");
          const b = (m.body ?? {}) as any;
          if (m.action === "msession.check") {
            await probeStartable();
            return void reply({});
          }
          if (m.action === "msession.start") {
            const blocked = authBlock();
            if (blocked) throw new Error(`agent sessions can't start here: ${blocked}`);
            const cli = clis.get(b.agent);
            if (!cli) throw new Error(`agent ${b.agent} can't be started here: ${startable.notes.find((n) => n.agent === b.agent)?.why ?? "not installed (or not found)"}`);
            const s = managed.start({ ...(b as StartBody), id: m.name, cli });
            return void reply({ msession: s.state });
          }
          if (m.action === "msession.diff") return void reply({ text: await managed.diff(m.name) });
          const s = managed.get(m.name);
          if (m.action === "msession.send") await s.send(String(b.text ?? ""));
          else if (m.action === "msession.approve") {
            if (!s.decide(String(b.approvalId ?? ""), !!b.allow)) throw new Error("that approval isn't waiting (answered, timed out, or not this session's)");
          } else if (m.action === "msession.interrupt") s.interrupt();
          else if (m.action === "msession.stop") s.stop();
          return void reply({ msession: s.state });
        } catch (e: any) {
          if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify({ type: "result", id: m.id, ok: false, error: String(e.message).slice(0, 500) } as H2C));
        }
        return;
      }
      if (m.type === "request" && m.action.startsWith("app.")) {
        const b = (m.body ?? {}) as { program?: unknown; args?: unknown; manifest?: unknown; steps?: unknown; why?: unknown };
        const reply = (r: { ok: boolean; error?: string; app?: AppResult; notNow?: true }) => sock.readyState === WebSocket.OPEN && sock.send(JSON.stringify({ type: "result", id: m.id, ...r } satisfies H2C));
        try {
          if (m.action === "app.open") return void reply({ ok: true, app: await startApp(sock, m.name, b) });
          if (m.action === "app.close") {
            const failed = await closeApp(String(b.why ?? "closed"), m.name);
            return void reply(failed ? { ok: false, error: failed } : { ok: true });
          }
          if (openApp?.jobId !== m.name || !openApp.app) throw new Error("the app isn't open any more");
          const steps = (Array.isArray(b.steps) ? b.steps : []).map((s) => parseStep(String(s)));
          const bad = steps.find((s) => "why" in s);
          if (bad && "why" in bad) throw new Error(bad.why);
          return void reply({ ok: true, app: await openApp.app.steps(steps.filter((s) => "do" in s)) });
        } catch (e: any) {
          return void reply({ ok: false, error: String(e.message).slice(0, 5000), ...(e instanceof NotNow ? { notNow: true as const } : {}) });
        }
      }
      if (m.type === "request" && m.action === "screenshot.take") {
        const r = await takeShot((m.body ?? {}) as Record<string, unknown>).catch((e: any) => ({ ok: false, error: String(e?.message ?? e).slice(0, 500), text: undefined }));
        if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify({ type: "result", id: m.id, ok: r.ok, ...(r.error ? { error: r.error } : {}), ...(r.text ? { text: r.text } : {}) } satisfies H2C));
        return;
      }
      if (m.type === "request") {
        const r = m.action === "service.start" ? await services.start(m.name) : m.action === "service.stop" ? await services.stop(m.name) : { ok: true, service: await services.status(m.name) };
        say(`${m.action} ${m.name}: ${r.ok ? "ok" : r.error}`);
        if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify({ type: "result", id: m.id, ok: r.ok, ...(r.error ? { error: r.error } : {}), ...(r.service ? { service: r.service } : {}) } satisfies H2C));
      }
    });
    sock.on("close", (code, reason) => {
      if (openApp?.sock === sock) void closeApp("the connection to the pool ended");
      if (ws !== sock) return;
      ws = undefined;
      if (code === 4003) {
        // Revoked: cut off. Ask to join again (the owner decides), never retry the old key.
        say("this helper's key was revoked; disconnected");
        const f = readCfg();
        delete f.key;
        writeCfg(f);
        cfg = readCfg();
        return void pair(base, "key revoked").then(again);
      }
      retry(`closed ${code} ${reason.toString()}`);
    });
    sock.on("error", (e) => say(`connection error: ${e.message}`));
  }

  // At once with the new key; with pairing off there is none, so the waits grow as for any other failure.
  const again = () => retry("trying again", cfg.pairing === false ? undefined : 0);
  let timer: NodeJS.Timeout | undefined;
  function retry(why: string, ms = backoff) {
    if (timer) return;
    say(`${why}; reconnecting in ${Math.round(ms / 1000)} s`);
    timer = setTimeout(() => {
      timer = undefined;
      void connect();
    }, ms);
    backoff = Math.min(backoff * 2, 30_000);
  }

  say(`maison-helper ${BUILD.version}+${BUILD.commit} as ${userName()}, settings ${CONFIG}`);
  await connect();
}

// ---------------------------------------------------------------------------------------------------------------
/**
 * The supervisor: runs `serve` and restarts it when it exits, and when this checkout's build changes (an update or a
 * rollback of Maison) once the new build has been still for a few seconds. Output goes to <home>/logs/helper.log.
 */
async function cmdRun() {
  fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
  const out = (s: string) => {
    appendCapped(LOG_FILE, s, LOG_CAPS.helper);
    if (process.stdout.isTTY || has("--console")) process.stdout.write(s);
  };
  const note = (m: string) => out(`${stamp()} [run] ${m}\n`);
  const commitOnDisk = () => {
    try {
      return JSON.parse(fs.readFileSync(buildFile(), "utf8")).commit as string;
    } catch {
      return undefined;
    }
  };
  let running = commitOnDisk();
  let child: ReturnType<typeof spawn> | undefined;
  let quick = 0;
  let stopping = false;
  const start = () => {
    const at = Date.now();
    child = spawn(SELF_EXE, [...SELF_ARGS, "serve"], { stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true, env: process.env });
    child.stdout!.on("data", (d) => out(d.toString()));
    child.stderr!.on("data", (d) => out(d.toString()));
    child.on("error", (e) => (note(`the helper didn't start: ${e.message}`), again("not started")));
    child.on("exit", (code, sig) => again(sig ?? code));
    const again = (why: unknown) => {
      child = undefined;
      if (stopping) return;
      quick = Date.now() - at < 30_000 ? quick + 1 : 0;
      const wait = Math.min(1000 * 2 ** quick, 60_000);
      note(`helper exited (${why}); starting again in ${wait / 1000} s`);
      setTimeout(start, wait);
    };
  };
  fs.writeFileSync(PID_FILE, String(process.pid));
  note(`supervising ${SELF} (build ${running ?? "unknown"})`);
  start();
  let seen = running;
  let seenAt = Date.now();
  setInterval(() => {
    const now = commitOnDisk();
    if (now !== seen) {
      seen = now;
      seenAt = Date.now();
      return;
    }
    // Restart once the new build has been in place for 10 s (npm run build writes it in steps).
    if (now && now !== running && Date.now() - seenAt > 10_000) {
      note(`Maison was updated (${running} -> ${now}); restarting the helper`);
      running = now;
      const old = child;
      if (!old) return start();
      if (old.connected) old.send("updated", () => {});
      setTimeout(() => stopChild(old, "SIGKILL"), 5000).unref();
    }
  }, 2000).unref();
  const bye = () => {
    stopping = true;
    try {
      if (fs.readFileSync(PID_FILE, "utf8") === String(process.pid)) fs.rmSync(PID_FILE);
    } catch {}
    stopChild(child);
    setTimeout(() => process.exit(0), 500);
  };
  process.on("SIGTERM", bye);
  process.on("SIGINT", bye);
  await new Promise(() => {});
}

// ---------------------------------------------------------------------------------------------------------------
function plan() {
  const name = flag("--name") ?? DEFAULT_NAME;
  // Settings as arguments, not environment variables: Windows would need a cmd.exe layer for those, whose quoting
  // conhost rewrites.
  const args = [...SELF_ARGS, "run", ...(process.env.MAISON_HELPER_HOME ? ["--home", HOME] : []), ...(process.env.MAISON_URL ? ["--url", process.env.MAISON_URL] : [])];
  const legacy = LEGACY_NAME ? installPlan({ name: LEGACY_NAME, program: stableNode(SELF_EXE), args }) : undefined;
  return { name, p: installPlan({ name, program: stableNode(SELF_EXE), args }), legacy };
}

async function cmdInstall() {
  const { name, p } = plan();
  if (!fs.existsSync(CONFIG)) say(`no ${CONFIG} yet: run maison-helper init first (it starts anyway, with every feature off)`);
  if (has("--dry-run")) {
    console.log(`# would write ${p.file}:\n${p.content}`);
    for (const c of p.commands) console.log(`# then: ${c.join(" ")}`);
    return;
  }
  fs.mkdirSync(path.join(HOME, "logs"), { recursive: true });
  const { legacy } = plan();
  if (legacy && fs.existsSync(legacy.file)) {
    say(`moving the helper from ${LEGACY_NAME} to ${name}`);
    removePlan(legacy, say);
  }
  if (!(await applyPlan(p, name, say))) process.exit(1);
  say(`installed as ${name}: it starts at every sign-in of ${userName()}, and now`);
}

/** Whether `pid` is a helper's supervisor: after a power cut the number in the file may be another program's. */
function isSupervisor(pid: number): boolean {
  const [cmd, args] =
    process.platform === "win32"
      ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`]]
      : ["ps", ["-ww", "-p", String(pid), "-o", "args="]];
  return /helper(\.mjs|[\\/]index\.js)"?\s+run\b/.test(spawnSync(cmd, args, { encoding: "utf8", windowsHide: true }).stdout ?? "");
}

function cmdUninstall() {
  const { p, legacy } = plan();
  removePlan(p, say);
  if (legacy && fs.existsSync(legacy.file)) removePlan(legacy, say);
  // Whatever the OS left running (a Windows task's node outlives /End).
  try {
    const pid = Number(fs.readFileSync(PID_FILE, "utf8"));
    if (pid && pid !== process.pid && isSupervisor(pid)) {
      if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      else process.kill(pid, "SIGTERM");
      say(`stopped the helper (pid ${pid})`);
    }
    fs.rmSync(PID_FILE, { force: true });
  } catch {}
}

function cmdStatus() {
  const { name, p, legacy } = plan();
  const st = legacy && !fs.existsSync(p.file) && fs.existsSync(legacy.file) ? installedState(legacy, LEGACY_NAME!) : installedState(p, name);
  // Windows says "Running" in its own language, so its supervisor's process counts too.
  if (process.platform === "win32" && st.installed && !st.running) {
    try {
      // A file from before the PC last started may name another program by now.
      st.running = fs.statSync(PID_FILE).mtimeMs > Date.now() - os.uptime() * 1000 && alive(Number(fs.readFileSync(PID_FILE, "utf8")));
    } catch {}
  }
  if (has("--json")) return console.log(JSON.stringify(st));
  console.log(`installed: ${st.installed ? "yes" : "no"} (${st.detail})`);
  console.log(`settings: ${fs.existsSync(CONFIG) ? CONFIG : `${CONFIG} (missing: maison-helper init)`}`);
  if (fs.existsSync(CONFIG)) {
    const c = readCfg();
    console.log(`helper id: ${helperIdOf(c)}, machine: ${machineName(c)}, key: ${c.key ? "yes" : "no"}`);
    for (const f of HELPER_FEATURES) {
      const x = (c.features as any)?.[f];
      console.log(`  ${f}: ${x?.enabled ? "on" : "off"}${x?.allow ? `, allows ${Object.keys(x.allow).join(", ") || "nothing"}` : ""}${x?.folders ? `, folders ${x.folders.join(", ")}` : ""}`);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Claude Code's hooks: exact live state for the sessions view. Installed into the user's own Claude settings
// only when they run `maison-helper hooks install`; no key goes into it (the hook posts to the helper on localhost).
const HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "PostToolUse", "Notification", "Stop", "SessionEnd"];
const HOOK_MARK = "--maison-hook";

function claudeSettingsFile() {
  return flag("--settings") ?? path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "settings.json");
}

function cmdHooks() {
  const what = argv[1];
  const file = claudeSettingsFile();
  let cur: any = {};
  try {
    cur = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e: any) {
    if (e.code !== "ENOENT") throw new Error(`${file}: ${e.message}; not changed`);
  }
  const hooks: Record<string, any[]> = cur.hooks && typeof cur.hooks === "object" ? cur.hooks : {};
  const ours = (g: any) => Array.isArray(g?.hooks) && g.hooks.length > 0 && g.hooks.every((h: any) => typeof h?.command === "string" && h.command.includes(HOOK_MARK));
  for (const e of Object.keys(hooks)) {
    hooks[e] = (Array.isArray(hooks[e]) ? hooks[e] : []).filter((g) => !ours(g));
    if (!hooks[e].length) delete hooks[e];
  }
  if (what === "install") {
    const q = (x: string) => `"${x.replace(/"/g, '\\"')}"`;
    const command = [SELF_EXE, ...SELF_ARGS].map(q).join(" ") + ` hook ${HOOK_MARK}`;
    for (const e of HOOK_EVENTS) (hooks[e] ??= []).push({ ...(e === "PostToolUse" ? { matcher: "*" } : {}), hooks: [{ type: "command", command, timeout: 5 }] });
  } else if (what !== "remove") throw new Error("usage: maison-helper hooks install|remove [--settings FILE]");
  const next = { ...cur, hooks };
  if (!Object.keys(hooks).length) delete next.hooks;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.maison-backup`);
  fs.writeFileSync(file, JSON.stringify(next, null, 2) + "\n");
  console.log(what === "install" ? `Claude Code's hooks report to this helper now (${file}; the previous file is ${file}.maison-backup). Undo: maison-helper hooks remove` : `the helper's hooks are removed from ${file}`);
}

/** What a hook runs: its event (stdin) to the helper, quickly; never an error the agent would see. */
async function cmdHook() {
  const chunks: Buffer[] = [];
  const t = setTimeout(() => process.exit(0), 3000);
  try {
    for await (const c of process.stdin) chunks.push(c as Buffer);
    const port = Number(fs.readFileSync(path.join(HOME, "hooks.port"), "utf8").trim());
    if (port > 0) await fetch(`http://127.0.0.1:${port}/hook`, { method: "POST", headers: { "content-type": "application/json" }, body: Buffer.concat(chunks).toString("utf8").slice(0, 65_536), signal: AbortSignal.timeout(2000) });
  } catch {}
  clearTimeout(t);
  process.exit(0);
}

const cmd = argv[0];
try {
  if (cmd === "init") await cmdInit();
  else if (cmd === "serve") await cmdServe();
  else if (cmd === "run") await cmdRun();
  else if (cmd === "install") await cmdInstall();
  else if (cmd === "uninstall") cmdUninstall();
  else if (cmd === "status") cmdStatus();
  else if (cmd === "hooks") cmdHooks();
  else if (cmd === "hook") await cmdHook();
  else if (cmd === "version") console.log(`${buildInfo().version}+${buildInfo().commit}`);
  else {
    // No command: the helper's commands (a wrong one was refused before anything ran).
    console.log(commandHelp(commandDef("helper")!));
  }
} catch (e: any) {
  console.error(`maison-helper: ${e.message}`);
  process.exit(1);
}
