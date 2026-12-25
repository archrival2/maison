// The acceptance suite's helpers: the CLI and the coordinator's REST and MCP endpoints, sample repositories made on the
// spot, the pool's own worker list (no machine is named anywhere: checks pick workers by OS, tools and placement).
import { spawn, spawnSync, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const CLI = path.join(ROOT, "packages/cli/dist/index.js");
export const WORKER = path.join(ROOT, "packages/worker/dist/index.js");
export const COORDINATOR = path.join(ROOT, "packages/coordinator/dist/index.js");
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const jobIdIn = (s) => (String(s).match(/\bj-[0-9a-f]{6,}\b/) ?? [])[0];
export const groupIdIn = (s) => (String(s).match(/\bg-[0-9a-f]{6,}\b/) ?? [])[0];
export const isWin = process.platform === "win32";

/** One run's context: where the pool is, how to reach it, and what each check found. */
export class Ctx {
  constructor({ url, token, env, work, opts }) {
    this.url = url;
    this.token = token;
    this.env = env; // for the CLI: MAISON_URL and the CLI's own config folder
    this.work = work;
    this.opts = opts;
    this.results = [];
    this.current = "";
    this.cleanups = [];
  }

  // ---------- results ----------
  check(name, ok, detail = "") {
    this.results.push({ check: this.current, name, ok: !!ok, detail });
    console.log(`${ok ? "PASS" : "FAIL"}  [${this.current}] ${name}${detail ? `  (${String(detail).replace(/\s+/g, " ").slice(0, 200)})` : ""}`);
    return !!ok;
  }
  skip(name, why) {
    this.results.push({ check: this.current, name, ok: "skip", detail: why });
    console.log(`SKIP  [${this.current}] ${name}  (${why})`);
  }
  /** A failure already known and tracked (`issue` says where): reported, but not a failure of this run. */
  known(name, issue, detail = "") {
    this.results.push({ check: this.current, name, ok: "known", issue, detail });
    console.log(`KNOWN [${this.current}] ${name}  (${issue}${detail ? `; ${String(detail).replace(/\s+/g, " ").slice(0, 160)}` : ""})`);
  }
  note(text) {
    console.log(`      [${this.current}] ${text}`);
  }

  // ---------- the CLI ----------
  /** Runs the CLI; returns { code, out, stdout, sec }. Never throws. */
  cli(cwd, ...a) {
    const start = Date.now();
    const r = spawnSync(process.execPath, [CLI, ...a], { cwd: cwd ?? this.work, env: this.env, encoding: "utf8", timeout: 900_000, maxBuffer: 256 << 20 });
    return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}`, stdout: r.stdout ?? "", sec: (Date.now() - start) / 1000 };
  }
  cliAsync(cwd, ...a) {
    return new Promise((res) => {
      const start = Date.now();
      const p = spawn(process.execPath, [CLI, ...a], { cwd: cwd ?? this.work, env: this.env });
      let out = "";
      p.stdout.on("data", (d) => (out += d));
      p.stderr.on("data", (d) => (out += d));
      p.on("close", (code) => res({ code, out, sec: (Date.now() - start) / 1000 }));
    });
  }
  cliJson(cwd, ...a) {
    const r = this.cli(cwd, ...a, "--json");
    try {
      return JSON.parse(r.stdout);
    } catch {
      throw new Error(`maison ${a.join(" ")} --json: exit ${r.code}: ${r.out.slice(0, 300)}`);
    }
  }
  /** `maison run`, then `maison job ID --wait 25` while it says "still running" (exit 3), as an agent would. */
  async runToVerdict(dir, extra = [], maxSec = 1200) {
    const calls = [];
    let r = this.cli(dir, "run", ".", ...extra);
    calls.push(r.sec);
    const first = r;
    const id = jobIdIn(r.out) ?? groupIdIn(r.out);
    const end = Date.now() + maxSec * 1000;
    while (r.code === 3 && id && Date.now() < end) {
      r = this.cli(dir, "job", id, "--wait", "25");
      calls.push(r.sec);
    }
    return { first, last: r, id, calls, maxCall: Math.max(...calls) };
  }
  /** A plugin command (maison release, maison mutate, ...) followed to its end; the --json result. */
  async plugin(dir, cmd, args, maxSec = 3600) {
    const r = this.cli(dir, cmd, ...args, "--wait", "50", "--json");
    let j = parseJsonLoose(r.stdout);
    const id = j?.id ?? j?.groupId ?? groupIdIn(r.out) ?? jobIdIn(r.out);
    const end = Date.now() + maxSec * 1000;
    let last = r;
    while (id && (last.code === 3 || ["queued", "running"].includes(j?.status)) && Date.now() < end) {
      last = this.cli(dir, "job", id, "--wait", "50", "--json");
      j = parseJsonLoose(last.stdout) ?? j;
    }
    return { code: last.code, out: r.out + last.out, json: j, id };
  }
  async waitJob(id, maxSec = 600) {
    const end = Date.now() + maxSec * 1000;
    for (;;) {
      const j = this.cliJson(undefined, "job", id, "--wait", String(Math.max(1, Math.min(50, Math.ceil((end - Date.now()) / 1000)))));
      if (!["queued", "running"].includes(j.status) || Date.now() > end) return j;
    }
  }
  push(dir, repo) {
    return this.cliJson(dir, "push", "--repo", repo);
  }
  submit(bundleId, { command, worker, timeout, type = "shell", action = "run" }) {
    const a = ["submit", "--bundle", bundleId, "--type", type, "--action", action, "--command", command];
    if (worker) a.push("--worker", worker);
    if (timeout) a.push("--timeout", String(timeout));
    return this.cliJson(undefined, ...a).jobId;
  }
  logs(id) {
    return this.cli(undefined, "logs", id, "--limit", "100000").out;
  }
  cancel(id) {
    if (id) this.cli(undefined, "cancel", id);
  }

  // ---------- HTTP ----------
  /**
   * fetch, tried once more on a socket the server had already closed: the CLI runs synchronously (spawnSync), so a
   * kept-alive connection can idle past the server's keep-alive while this process can't see it close.
   */
  async fetch(u, init) {
    // Several idle sockets can have gone stale at once: try up to three times.
    for (let i = 0; ; i++) {
      try {
        return await fetch(u, init);
      } catch (e) {
        if (i === 2 || !["ECONNRESET", "EPIPE", "UND_ERR_SOCKET"].includes(e.cause?.code)) throw e;
      }
    }
  }
  headers(extra = {}) {
    return { ...(this.token ? { authorization: `Bearer ${this.token}` } : {}), ...extra };
  }
  async get(p) {
    const r = await this.fetch(this.url + p, { headers: this.headers() });
    if (!r.ok) throw new Error(`GET ${p}: HTTP ${r.status}`);
    return r.json();
  }
  async workers() {
    const w = await this.get("/api/workers");
    return Array.isArray(w) ? w : w.workers ?? [];
  }
  /** Online workers that take unpinned jobs; with a predicate, only those. */
  async online(pred = () => true) {
    return (await this.workers()).filter((w) => (w.online ?? w.status === "online") && pred(w));
  }

  /** A minimal Streamable HTTP MCP client: tools and call(name, args) -> text. */
  async mcp() {
    const h = this.headers({ "content-type": "application/json", accept: "application/json, text/event-stream" });
    const post = async (body, sid) => {
      const r = await this.fetch(`${this.url}/mcp`, { method: "POST", headers: { ...h, ...(sid ? { "mcp-session-id": sid } : {}) }, body: JSON.stringify(body) });
      const t = await r.text();
      const d = t.trim().startsWith("{") ? t : t.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).pop();
      return { sid: r.headers.get("mcp-session-id"), m: d ? JSON.parse(d) : null };
    };
    const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "maison-acceptance", version: "1" } } });
    await post({ jsonrpc: "2.0", method: "notifications/initialized" }, init.sid);
    let n = 10;
    const tools = (await post({ jsonrpc: "2.0", id: n++, method: "tools/list" }, init.sid)).m?.result?.tools ?? [];
    const call = async (name, a = {}) => {
      const r = await post({ jsonrpc: "2.0", id: n++, method: "tools/call", params: { name, arguments: a } }, init.sid);
      return (r.m?.result?.content ?? []).map((c) => c.text ?? "").join("\n");
    };
    return { tools, call };
  }

  // ---------- repositories made on the spot ----------
  makeRepo(name, files) {
    const d = path.join(this.work, name);
    for (const [f, c] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true });
      fs.writeFileSync(path.join(d, f), c);
    }
    git(d, "init", "-q", "-b", "main");
    git(d, "add", "-A");
    git(d, "commit", "-qm", "init");
    return d;
  }

  // ---------- temporary workers (only with a join code: an owner key, or local mode) ----------
  /** A join code for temporary workers, or undefined (the key may not make one; the pool may have auth off). */
  joinCode() {
    if (this._join !== undefined) return this._join;
    const r = this.cli(undefined, "join-code", "--uses", "10", "--expires", "120");
    return (this._join = r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null);
  }
  /** Temporary workers join the pool under its owner's say: --temp-workers, or local mode. */
  tempWorkersAllowed() {
    return this.opts.local || this.opts.tempWorkers;
  }
  startTempWorker(id, { labels = "acceptance", maxJobs = 1 } = {}) {
    const home = path.join(this.work, `worker-${id}`);
    fs.mkdirSync(home, { recursive: true });
    const wenv = { ...this.env, MAISON_HOME: home, MAISON_LOG_FILE: path.join(home, "worker.log") };
    const code = this.joinCode();
    const init = ["init", "--url", this.url, "--id", id, "--max-jobs", String(maxJobs), "--labels", labels, ...(code ? ["--join", code] : [])];
    execFileSync(process.execPath, [WORKER, ...init], { env: wenv, stdio: "pipe" });
    // A short-lived worker doesn't look for installed tools (that can take minutes on a well-stocked machine).
    const cfgFile = path.join(home, "config/worker.json");
    fs.writeFileSync(cfgFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfgFile, "utf8")), findTools: false }, null, 2));
    const p = spawn(process.execPath, [WORKER, "run"], { env: wenv, stdio: "ignore" });
    const w = { id, p, home, log: () => (fs.existsSync(wenv.MAISON_LOG_FILE) ? fs.readFileSync(wenv.MAISON_LOG_FILE, "utf8") : "") };
    this.cleanups.push(() => this.stopTempWorker(w));
    return w;
  }
  stopTempWorker(w) {
    if (w.stopped) return;
    w.stopped = true;
    try {
      if (!isWin) w.p.kill("SIGCONT");
    } catch {}
    try {
      w.p.kill("SIGKILL");
    } catch {}
    this.cli(undefined, "forget-worker", w.id);
  }
  async waitOnline(id, sec = 180) {
    for (let i = 0; i < sec; i++) {
      if ((await this.workers()).some((w) => (w.workerId ?? w.id) === id && (w.online ?? w.status === "online"))) return true;
      await sleep(1000);
    }
    return false;
  }
}

export const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=acceptance", "-c", "user.email=acceptance@example.invalid", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8" });
export const wid = (w) => w.workerId ?? w.id;
export const osOf = (w) => w.os ?? w.platform ?? w.capabilities?.os;
/** Whether a worker's probes proved a tool's capability (cap omitted: the tool is there). */
export const hasCap = (w, tool, cap) => (w.tools ?? []).some((t) => t.tool === tool && (!cap || t.caps?.[cap]?.ok));
/** Whether a worker takes jobs that don't name it. */
export const takesUnpinned = (w) => !w.placement || w.placement === "any";
export function parseJsonLoose(s) {
  try {
    return JSON.parse(s);
  } catch {
    const i = String(s).indexOf("{");
    try {
      return i >= 0 ? JSON.parse(String(s).slice(i)) : undefined;
    } catch {
      return undefined;
    }
  }
}
export function sha256(file) {
  return execFileSync(process.execPath, ["-e", "const c=require('crypto').createHash('sha256');c.update(require('fs').readFileSync(process.argv[1]));console.log(c.digest('hex'))", file], { encoding: "utf8" }).trim();
}
export function walk(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}
export const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
