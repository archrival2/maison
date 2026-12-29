// Test helpers: an in-process coordinator on a random port, a scriptable fake worker, and a real worker process.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import WebSocket from "ws";
import { openDb } from "../packages/coordinator/dist/db.js";
import { Coordinator } from "../packages/coordinator/dist/core.js";
import { startServer } from "../packages/coordinator/dist/server.js";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Remove a test folder; on Windows files of a process that just ended can stay locked a moment: retry, then leave it. */
/**
 * Whether a child process is still running. On Windows a killed process has signalCode "SIGTERM" and exitCode null:
 * checking only exitCode, a second stop waits for an exit event that has already come.
 */
export const running = (p) => p.exitCode === null && p.signalCode === null;

/** The CLI's entry, run with `node CLI ...`. */
export const CLI = path.join(ROOT, "packages/cli/dist/index.js");

/**
 * Where a CLI run without a MAISON_HOME of its own looks for the user's settings: an empty folder of this test process.
 * On a machine that is in a pool, the real ones hold that pool's key and certificate.
 */
let nobody;
function noSettings() {
  if (!nobody) {
    nobody = tmpDir("bm-nobody-");
    process.once("exit", () => rmQuiet(nobody));
  }
  return { XDG_CONFIG_HOME: path.join(nobody, "settings"), XDG_DATA_HOME: path.join(nobody, "data"), APPDATA: path.join(nobody, "settings"), LOCALAPPDATA: path.join(nobody, "data") };
}

/**
 * The environment and folder a CLI run gets. url is MAISON_URL. home is MAISON_HOME: a folder; null to unset it;
 * "inherit" for the test's own; by default a fresh folder that is removed afterwards. env is added last.
 */
function cliEnv({ url, home, env = {} } = {}) {
  const own = home === undefined ? tmpDir("bm-cli-") : undefined;
  const h = home === "inherit" ? {} : { MAISON_HOME: home === undefined ? own : (home ?? undefined) };
  return { own, env: { ...process.env, ...(own ? {} : noSettings()), ...(url !== undefined ? { MAISON_URL: url } : {}), ...h, ...env } };
}

/**
 * Run the CLI and wait: { code, out, err, ms }. With merge, stderr goes into out as well, in the order it came.
 * cwd and input are the child's. The tests' own cli() helpers are this with their arguments in their own order.
 */
export function runCli(args, o = {}) {
  const { own, env } = cliEnv(o);
  const t0 = Date.now();
  const p = spawn(process.execPath, [CLI, ...args], { cwd: o.cwd, env });
  let out = "";
  let err = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => ((err += d), o.merge && (out += d)));
  if (o.input !== undefined) p.stdin.end(o.input);
  return new Promise((r) =>
    p.on("close", (code) => {
      if (own) rmQuiet(own);
      r({ code, out, err, ms: Date.now() - t0 });
    }),
  );
}

/** runCli, synchronously: spawnSync's result. MAISON_URL is a closed port unless url says otherwise. */
export function runCliSync(args, o = {}) {
  const { own, env } = cliEnv({ url: "http://127.0.0.1:9", ...o });
  try {
    return spawnSync(process.execPath, [CLI, ...args], { cwd: o.cwd, encoding: "utf8", timeout: o.timeoutMs ?? 20_000, env, ...(o.input !== undefined ? { input: o.input } : {}) });
  } finally {
    if (own) rmQuiet(own);
  }
}

/** A TCP port that was free a moment ago, on 127.0.0.1. */
export async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  return port;
}

const GIT_ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
/** git in cwd, as a test's own identity, with no signing and main as the first branch: its stdout, or it throws. */
export function git(cwd, ...a) {
  const r = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...a], { cwd, encoding: "utf8", env: { ...process.env, ...GIT_ENV } });
  if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

export function rmQuiet(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {}
}

/**
 * Every process the helpers start, stopped when this test file's process exits (npm test runs node:test with --test-force-exit, through scripts/run-tests.mjs):
 * a test that timed out never reaches its finally, and a worker or `maison mcp` left running would otherwise keep
 * running after the suite (on Windows it also kept the file, and so the whole run, from ending).
 */
const children = new Set();
export function track(p) {
  children.add(p);
  p.once("exit", () => children.delete(p));
  return p;
}
process.on("exit", () => {
  for (const p of children) {
    try {
      p.kill("SIGKILL");
    } catch {}
  }
});

const inTmp = new Set();
export function tmpDir(prefix = "bm-test-") {
  const own = fs.realpathSync(os.tmpdir());
  // In a job of the pool it is deep in the home folder: a worker's sockets don't fit below that, and a sandbox treats a
  // home folder differently. Nobody empties /tmp after a job, so the folder goes with this process.
  if (process.platform !== "linux" || own.length <= 20) return fs.mkdtempSync(path.join(own, prefix));
  const dir = fs.mkdtempSync(path.join("/tmp", prefix));
  if (!inTmp.size) process.once("exit", () => inTmp.forEach(rmQuiet));
  inTmp.add(dir);
  return dir;
}

/** Windows starts processes several times slower (and the suite runs files in parallel): waits get longer there. */
export const SLOW = process.platform === "win32" ? 3 : 1;

export async function waitFor(fn, { timeoutMs = 20_000, everyMs = 50, what = "condition" } = {}) {
  const end = Date.now() + timeoutMs * SLOW;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(everyMs);
  }
}

/** Coordinator + HTTP/WS server on 127.0.0.1:<random>. */
export async function startCoordinator(opts = {}) {
  const home = opts.home ?? tmpDir("bm-coord-");
  const db = openDb(path.join(home, "db"));
  const c = new Coordinator(db, { defaultTimeoutSec: 600, retentionDays: 14, storeDir: path.join(home, "repos"), bundlesDir: path.join(home, "bundles"), definitions: [TEST_DEFINITIONS], ...opts.core });
  const cfg = {
    host: "127.0.0.1",
    port: 0,
    publicUrl: "http://127.0.0.1",
    requireAuth: false,
    enrollmentToken: "x",
    clientToken: "y",
    defaultTimeoutSec: 600,
    retentionDays: 14,
    mdns: false,
    maxBundleMB: 100,
    ...opts.configFile,
    ...opts.cfg,
  };
  // Settings edit this file; it starts as what the test asked for.
  const configFile = path.join(home, "coordinator.json");
  if (!fs.existsSync(configFile)) fs.writeFileSync(configFile, JSON.stringify(opts.configFile ?? {}, null, 2));
  const server = await startServer(c, cfg, { tls: opts.tls, configFile, home, updates: opts.updates });
  const url = `${opts.tls ? "https" : "http"}://127.0.0.1:${server.address().port}`;
  return {
    c,
    db,
    url,
    home,
    port: server.address().port,
    server,
    /** keep: leave the data dir for a restart on the same home. */
    async close({ keep = false } = {}) {
      c.close();
      server.closeAllConnections?.();
      await new Promise((r) => server.close(() => r()));
      db.close();
      if (!keep) rmQuiet(home);
    },
  };
}

export function workerInfo(workerId, over = {}) {
  return {
    workerId,
    hostname: workerId,
    os: { family: "linux", version: "test", arch: "x64" },
    cpuCores: 4,
    cpuModel: "test",
    memTotalMB: 8192,
    diskFreeMB: 100_000,
    capabilities: [{ type: "shell", versions: ["sh"], actions: ["run"], tools: {} }],
    benchScore: 1000,
    labels: [],
    maxConcurrentJobs: 1,
    agentVersion: "test",
    protocolVersion: 1,
    ...over,
  };
}

/**
 * A fake worker speaking the WebSocket protocol. Behaviour per job is scripted:
 *   runMs: how long a job "runs"; cleanupMs: delay between job_done and freeing the slot (a race the slots test provokes);
 *   onJob(job, fw): optional override; register: more fields for the register message.
 */
export class FakeWorker {
  constructor(url, workerId, o = {}) {
    this.url = url;
    this.workerId = workerId;
    this.o = { runMs: 30, cleanupMs: 0, maxJobs: 1, ...o };
    this.running = new Set();
    this.unacked = new Map();
    this.received = [];
    this.rejections = [];
    this.acks = [];
    this.sendResultsOnline = true;
  }

  connect({ runningJobs, finishedJobs } = {}) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url.replace(/^http/, "ws") + "/ws");
      this.ws = ws;
      ws.on("open", () =>
        ws.send(
          JSON.stringify({
            type: "register",
            info: workerInfo(this.workerId, { maxConcurrentJobs: this.o.maxJobs, ...this.o.info }),
            runningJobs: runningJobs ?? [...this.running],
            ...(this.o.features ? { features: this.o.features } : {}),
            ...(this.o.lossless ? { finishedJobs: finishedJobs ?? [...this.unacked.keys()] } : {}),
            ...this.o.register,
          }),
        ),
      );
      ws.on("error", reject);
      ws.on("message", (raw) => {
        const m = JSON.parse(raw.toString());
        this.received.push(m);
        if (m.type === "registered") {
          if (this.o.lossless) for (const msg of this.unacked.values()) this.send(msg);
          resolve();
        } else if (m.type === "job") (this.o.onJob ?? ((j) => this.defaultJob(j)))(m.job, this);
        else if (m.type === "job_ack") {
          this.acks.push(m.jobId);
          this.unacked.delete(m.jobId);
        } else if (m.type === "relay_open") void this.relayOpen(m);
        else if (m.type === "relay_cancel") this.relays?.get(m.id)?.abort(new Error("cancelled"));
      });
    });
  }

  send(m) {
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(m));
  }

  /**
   * Relay like the real worker, without its backpressure: o.relay maps a server id to its base URL; requests
   * for other servers or paths are refused. Every request is recorded in this.relayed.
   */
  async relayOpen(m) {
    (this.relayed ??= []).push(m);
    const url = this.o.relay?.[m.server];
    if (!url) {
      this.send({ type: "relay_head", id: m.id, status: 404, contentType: "application/json" });
      return this.send({ type: "relay_end", id: m.id });
    }
    const ac = new AbortController();
    (this.relays ??= new Map()).set(m.id, ac);
    try {
      const r = await fetch(url + m.path, { method: m.body !== undefined ? "POST" : "GET", headers: { "content-type": "application/json" }, body: m.body, signal: ac.signal });
      this.send({ type: "relay_head", id: m.id, status: r.status, contentType: r.headers.get("content-type") ?? undefined });
      for await (const c of r.body ?? []) for (let i = 0; i < c.length; i += 32768) this.send({ type: "relay_data", id: m.id, data: Buffer.from(c.subarray(i, i + 32768)).toString("base64") });
      this.send({ type: "relay_end", id: m.id });
    } catch (e) {
      this.send({ type: "relay_end", id: m.id, error: ac.signal.aborted ? "cancelled" : `the model server failed: ${e?.cause?.code ?? e?.message}` });
    } finally {
      this.relays.delete(m.id);
    }
  }

  heartbeat(extra = {}) {
    this.send({
      type: "heartbeat",
      load1: 0,
      memFreeMB: 1000,
      diskFreeMB: 100_000,
      runningJobs: [...this.running],
      healthy: true,
      ...(this.o.lossless ? { finishedJobs: [...this.unacked.keys()] } : {}),
      ...extra,
    });
  }

  done(jobId, status = "passed") {
    const msg = { type: "job_done", jobId, status, exitCode: status === "passed" ? 0 : 1, durationMs: 10, summary: { failures: [], errors: [], steps: [] } };
    if (this.o.lossless) this.unacked.set(jobId, msg);
    if (this.sendResultsOnline) this.send(msg);
  }

  defaultJob(job) {
    if (this.running.size >= this.o.maxJobs || this.running.has(job.jobId)) {
      this.rejections.push(job.jobId);
      this.heartbeat();
      this.send({ type: "job_rejected", jobId: job.jobId, reason: this.running.has(job.jobId) ? "already running" : "no free slot" });
      return;
    }
    this.running.add(job.jobId);
    this.send({ type: "job_started", jobId: job.jobId });
    setTimeout(() => {
      if (this.o.freeBeforeDone) this.running.delete(job.jobId);
      this.done(job.jobId);
      setTimeout(() => this.running.delete(job.jobId), this.o.cleanupMs).unref();
    }, this.o.runMs).unref();
  }

  async close() {
    this.ws?.terminate();
    await sleep(20);
  }
}

/** A git repo with one commit, usable as a `git` job source or for `maison push`. */
export function makeRepo(files = { "README.md": "hello\n" }) {
  const dir = tmpDir("bm-repo-");
  const g = (...a) => git(dir, ...a);
  g("init", "-q", "-b", "main");
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), c);
  }
  g("add", "-A");
  g("commit", "-q", "-m", "init");
  return { dir, git: g, head: () => g("rev-parse", "HEAD") };
}

/** Start the real worker (packages/worker/dist) against `url`. */
/** Definitions only the tests use (a stand-in engine, gpuengine), as an owner adds their own in <data>/config/plugins. */
export const TEST_DEFINITIONS = path.join(ROOT, "test/fixtures/definitions");

export function startRealWorker(url, { workerId = "real-worker", maxJobs = 1, env = {}, config = {}, home: given } = {}) {
  const home = given ?? tmpDir("bm-worker-");
  const cfgFile = path.join(home, "worker.json");
  // No back-off for the user: the machine running the tests is busy with them.
  // (A worker restarted on its own home keeps its file.)
  if (!fs.existsSync(cfgFile)) fs.writeFileSync(cfgFile, JSON.stringify({ workerId, labels: [], maxConcurrentJobs: maxJobs, minDiskFreeMB: 0, keepFailedJobDirs: false, backOff: { thresholdPct: 100 }, findTools: false, definitions: [TEST_DEFINITIONS], ...config }));
  // No real GPU unless a test gives a fake one: the machine's own (laptop's 4 GB Quadro, a 3090 that a model
  // server fills) would change placement from one test machine to the next.
  const noGpu = path.join(home, "no-nvidia-smi");
  // Nor the machine's podman or Apple tools: a test that wants them gives stand-ins (MAISON_PODMAN,
  // MAISON_APPLE_TOOLS). Only NVIDIA's GPU load, which noGpu hides (other vendors' would be the machine's).
  // Plenty of memory, whatever else the machine does: one that runs short would take no jobs.
  const memory = path.join(home, "memory.json");
  fs.writeFileSync(memory, JSON.stringify({ totalMB: Math.round(os.totalmem() / 1048576), availableMB: Math.round(os.totalmem() / 1048576) }));
  const e = { ...process.env, MAISON_HOME: home, MAISON_URL: url, MAISON_WORKER_CONFIG: cfgFile, MAISON_FAKE_BENCH: "1000", MAISON_NVIDIA_SMI: noGpu, MAISON_GPU_LOAD: "nvidia", MAISON_GPU_BENCH: "0", MAISON_PODMAN: path.join(home, "no-podman"), MAISON_APPLE_TOOLS: path.join(home, "no-apple-tools"), MAISON_LLM_URLS: "", MAISON_TEST_MEMORY: memory, ...env };
  delete e.MAISON_LOG_FILE;
  // Set by the test runner: a job's own `node --test` would report to this run instead of failing.
  delete e.NODE_TEST_CONTEXT;
  const p = track(spawn(process.execPath, [path.join(ROOT, "packages/worker/dist/index.js"), "run"], { env: e, stdio: ["ignore", "pipe", "pipe"] }));
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  return {
    p,
    home,
    log: () => out,
    /** keep: leave its home (and worker.json) for a restart. */
    async stop({ keep = false } = {}) {
      if (running(p)) {
        p.kill("SIGTERM");
        await new Promise((r) => p.once("exit", r));
      }
      // A grandchild that outlives the worker (e.g. a build server) can hold the pipes open.
      p.stdout.destroy();
      p.stderr.destroy();
      if (!keep) rmQuiet(home);
    },
  };
}

/** A stand-in dotnet in DIR: it lists VERSIONS as installed in ROOT, and says which one ran for anything else. */
export function fakeDotnet(dir, versions, root = dir) {
  const win = process.platform === "win32";
  const exe = path.join(dir, win ? "dotnet.cmd" : "dotnet");
  fs.mkdirSync(path.join(root, "sdk"), { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  const sdks = path.join(root, "sdk");
  const ran = `RAN ${versions.join(",")} DOTNET_ROOT=`;
  const text = win
    ? ["@echo off", 'if not "%~1"=="--list-sdks" goto run', ...versions.map((v) => `echo ${v} [${sdks}]`), "exit /b 0", ":run", `echo ${ran}%DOTNET_ROOT%.`, ""].join("\r\n")
    : ["#!/bin/sh", 'if [ "$1" = "--list-sdks" ]; then', ...versions.map((v) => `echo '${v} [${sdks}]'`), "exit 0; fi", `echo "${ran}$DOTNET_ROOT."`, ""].join("\n");
  fs.writeFileSync(exe, text, { mode: 0o755 });
  return exe;
}

export const shellJob = (source, command = "echo hi", over = {}) => ({ repoName: "t", source, type: "shell", action: "run", command, ...over });

export async function waitJobs(c, ids, timeoutMs = 60_000) {
  const terminal = ["passed", "failed", "error", "cancelled", "timeout"];
  await waitFor(() => ids.every((id) => terminal.includes(c.getJob(id)?.status)), { timeoutMs, what: `jobs ${ids.join(",")} to finish` });
  return ids.map((id) => c.getJob(id));
}

export function systemLog(c, id) {
  return c.getLogs(id, 0, 10_000).lines.filter((l) => l.startsWith("[maison]"));
}

/** `maison push --json` in repoDir against url (async: the coordinator usually runs in this process). */
export async function cliPush(url, repoDir, ...extra) {
  const { code, out, err } = await runCli(["push", "--json", ...extra], { url, cwd: repoDir });
  if (code !== 0) throw new Error(`push failed (${code}): ${err}`);
  return JSON.parse(out.trim().split("\n").at(-1));
}

/** `maison mcp` as an agent client starts it: a child process speaking MCP over stdio, in `cwd`. */
export async function stdioClient(t, url, cwd, { roots, env = {} } = {}) {
  const home = tmpDir("bm-mcp-");
  const client = new Client({ name: "test-agent", version: "0" }, roots ? { capabilities: { roots: {} } } : {});
  if (roots) client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: roots.map((r) => ({ uri: pathToFileURL(r).href, name: path.basename(r) })) }));
  const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], cwd, env: { ...process.env, MAISON_URL: url, MAISON_HOME: home, ...env }, stderr: "pipe" });
  await client.connect(transport);
  const pid = transport.pid;
  t.after(async () => {
    // Bounded: a close that doesn't finish (Windows, a loaded machine) must not hold the file open.
    await Promise.race([client.close(), sleep(5000)]);
    try {
      if (pid) process.kill(pid, "SIGKILL");
    } catch {}
    rmQuiet(home);
  });
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return { text: r.content.map((c) => c.text).join("\n"), isError: !!r.isError, content: r.content };
  };
  return { client, call };
}
