#!/usr/bin/env node
// How fast the everyday CLI commands start, from the release build, on one worker per OS.
//
//   node scripts/perf-cli.mjs [--workers ID,ID] [--baseline] [--json]
//       On the pool: a job on one worker of each OS (online, placement normal, its own hardware where there's a
//       choice), one after another. Each job's timings are compared with that worker's baseline, kept on the
//       coordinator in the perfBaselines setting, never in the repository. --baseline saves them as the new
//       baselines. It uses this checkout's CLI and its saved key: one that may submit and read, and change settings
//       for --baseline. From a schedule, the key comes from the MAISON_PERF_KEY secret (CONTRIBUTING.md).
//   node scripts/perf-cli.mjs --measure [--release DIR] [--runs N] [--json]
//       Here: what each job runs. Builds the release (npm run build first) unless given one, starts a coordinator
//       of its own on 127.0.0.1 for the command that asks one, and times each command N times (default 7).
//
// A command more than 20% slower than its baseline fails (exit 1). A run on a busy machine (its CPU over 30% busy
// before the timings, or other jobs running on the worker) is reported as not comparable, and fails nothing.
// Targets, reported for each machine: help, the overview and --version within 150 ms of bare Node, and a coordinator
// command within one round trip of the overview.
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const arg = (n) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
const has = (n) => args.includes(n);
export const SLOWER = 0.2;
export const BUSY = 0.3;
export const NEAR_NODE_MS = 150;
const MARK = "perf-cli: ";

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

/** The machine's CPU busy share over `ms`. */
async function cpuBusy(ms = 1000) {
  const t = () => os.cpus().reduce((a, c) => ({ idle: a.idle + c.times.idle, all: a.all + Object.values(c.times).reduce((x, y) => x + y, 0) }), { idle: 0, all: 0 });
  const a = t();
  await new Promise((r) => setTimeout(r, ms));
  const b = t();
  return b.all > a.all ? Math.round((1 - (b.idle - a.idle) / (b.all - a.all)) * 100) / 100 : 0;
}

const freePort = () =>
  new Promise((res, rej) => {
    const s = net.createServer();
    s.on("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
  });

/** Compares one machine's timings with its baseline: the commands more than 20% slower. */
export function compare(ms, base) {
  const slower = [];
  for (const [cmd, b] of Object.entries(base?.ms ?? {})) {
    const now = ms[cmd];
    if (typeof now === "number" && b > 0 && now > b * (1 + SLOWER)) slower.push({ cmd, ms: now, baseline: b, pct: Math.round((now / b - 1) * 100) });
  }
  return slower;
}

/** The targets for one machine's timings. */
export function targets(ms) {
  const out = [];
  for (const c of ["--version", "help", "overview"]) if (typeof ms[c] === "number") out.push({ what: `${c} within ${NEAR_NODE_MS} ms of bare Node`, ok: ms[c] - ms.node <= NEAR_NODE_MS, ms: Math.round(ms[c] - ms.node) });
  if (typeof ms.whoami === "number" && typeof ms.roundTrip === "number") out.push({ what: "whoami within one round trip of the overview", ok: ms.whoami - ms.overview <= ms.roundTrip + NEAR_NODE_MS / 3, ms: Math.round(ms.whoami - ms.overview) });
  return out;
}

// ------------------------------------------------------------------------------------------------ --measure

async function measure() {
  const runs = Number(arg("--runs") ?? 7);
  // What the machine was doing before this script did anything: building the release and starting a coordinator
  // would count as busy. A build that just ended leaves work behind it (an indexer reading the new files), so it
  // waits up to 30 s for the CPU to settle; a machine still busy then is what's reported.
  let busyBefore = await cpuBusy(1000);
  for (let i = 0; i < 29 && busyBefore > BUSY; i++) busyBefore = await cpuBusy(1000);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "maison-perf-"));
  let co;
  try {
    let rel = arg("--release");
    if (!rel) {
      const b = spawnSync(process.execPath, [path.join(ROOT, "scripts/release/build.mjs"), "--out", path.join(tmp, "rel")], { encoding: "utf8" });
      if (b.status !== 0) throw new Error(`the release build failed: ${b.stderr || b.stdout}`);
      rel = path.join(tmp, "rel", fs.readdirSync(path.join(tmp, "rel")).find((f) => /^maison-[^/]+$/.test(f) && fs.statSync(path.join(tmp, "rel", f)).isDirectory()));
    }
    const maison = path.join(rel, "lib", "maison.mjs");
    if (!fs.existsSync(maison)) throw new Error(`no ${maison}: is ${rel} a release folder?`);
    const cliHome = path.join(tmp, "cli");
    fs.mkdirSync(cliHome);
    const baseEnv = { ...process.env, MAISON_HOME: cliHome, MAISON_URL: undefined, MAISON_TOKEN: undefined, MAISON_TOKEN_FILE: undefined, NO_COLOR: "1" };

    // A coordinator of its own: plain HTTP on 127.0.0.1, no mDNS, keys required, a read key for the CLI.
    const coHome = path.join(tmp, "co");
    fs.mkdirSync(coHome);
    const port = await freePort();
    const coEnv = { ...baseEnv, MAISON_HOME: coHome };
    const init = spawnSync(process.execPath, [maison, "coordinator", "init", "--port", String(port)], { env: coEnv, encoding: "utf8" });
    if (init.status !== 0) throw new Error(`coordinator init failed: ${init.stderr}`);
    const cfgFile = path.join(coHome, "config", "coordinator.json");
    const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
    Object.assign(cfg, { host: "127.0.0.1", publicUrl: `http://127.0.0.1:${port}`, mdns: false, tls: "off" });
    fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
    co = spawn(process.execPath, [maison, "coordinator", "run"], { env: coEnv, stdio: "ignore" });
    const url = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 100; i++) {
      if (await fetch(`${url}/api/ca`).then(() => true, () => false)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const key = spawnSync(process.execPath, [maison, "coordinator", "key", "create", "perf", "--scopes", "read"], { env: coEnv, encoding: "utf8" });
    if (key.status !== 0) throw new Error(`coordinator key create failed: ${key.stderr}`);
    // Printed once, alone on standard output.
    const token = key.stdout.trim();
    const tokenFile = path.join(tmp, "key");
    fs.writeFileSync(tokenFile, token, { mode: 0o600 });

    const cmds = {
      node: [["-e", "0"], baseEnv],
      "--version": [[maison, "--version"], baseEnv],
      help: [[maison, "help"], baseEnv],
      overview: [[maison], baseEnv],
      whoami: [[maison, "whoami"], { ...baseEnv, MAISON_URL: url, MAISON_TOKEN_FILE: tokenFile }],
    };
    const times = Object.fromEntries(Object.keys(cmds).map((k) => [k, []]));
    // Round by round, so a moment of load touches every command alike. One run first, not counted: the disk cache.
    for (let round = -1; round < runs; round++)
      for (const [name, [a, env]] of Object.entries(cmds)) {
        const t0 = process.hrtime.bigint();
        const r = spawnSync(process.execPath, a, { env, encoding: "utf8" });
        const ms = Number(process.hrtime.bigint() - t0) / 1e6;
        if (r.status !== 0) throw new Error(`maison ${a.slice(1).join(" ")} failed (exit ${r.status}): ${(r.stderr || r.stdout).slice(0, 300)}`);
        if (round >= 0) times[name].push(ms);
      }
    const rt = [];
    for (let i = 0; i < runs; i++) {
      const t0 = process.hrtime.bigint();
      await (await fetch(`${url}/api/whoami`, { headers: { authorization: `Bearer ${token}` } })).arrayBuffer();
      rt.push(Number(process.hrtime.bigint() - t0) / 1e6);
    }
    const ms = Object.fromEntries(Object.entries(times).map(([k, v]) => [k, Math.round(median(v))]));
    ms.roundTrip = Math.round(median(rt) * 10) / 10;
    return { os: `${process.platform} ${os.release()} ${os.arch()}`, node: process.versions.node, runs, busy: busyBefore, ms, targets: targets(ms) };
  } finally {
    if (co && co.exitCode === null) {
      co.kill();
      await new Promise((r) => co.once("exit", r));
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}

const table = (r) =>
  Object.entries(r.ms)
    .map(([k, v]) => `  ${k.padEnd(10)} ${String(v).padStart(6)} ms`)
    .join("\n");

// ------------------------------------------------------------------------------------------------ on the pool

async function pool() {
  // From a schedule (a job has no key of its own): the key in the MAISON_PERF_KEY secret, as a file the CLI reads.
  if (process.env.MAISON_PERF_KEY && !process.env.MAISON_TOKEN_FILE) {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "maison-perf-key-")), "key");
    fs.writeFileSync(f, process.env.MAISON_PERF_KEY, { mode: 0o600 });
    process.env.MAISON_TOKEN_FILE = f;
    process.on("exit", () => fs.rmSync(path.dirname(f), { recursive: true, force: true }));
  }
  const { api } = await import(path.join(ROOT, "packages/cli/dist/core.js"));
  const cli = path.join(ROOT, "packages/cli/dist/index.js");
  const all = await api("GET", "/api/workers");
  const named = arg("--workers")?.split(",").filter(Boolean);
  let chosen;
  if (named) {
    chosen = named.map((id) => all.find((w) => w.workerId === id) ?? die(`no worker ${id} online`));
  } else {
    const byOs = new Map();
    const ok = all.filter((w) => w.online && w.healthy !== false && !w.placement);
    // Not a container (its timings are the container's), then its own hardware (WSL shares its host's), then the
    // fastest.
    const container = (w) => Number((w.labels ?? []).includes("container"));
    ok.sort((a, b) => container(a) - container(b) || Number(!!a.sharesHardwareWith) - Number(!!b.sharesHardwareWith) || (b.benchScore ?? 0) - (a.benchScore ?? 0) || a.workerId.localeCompare(b.workerId));
    for (const w of ok) {
      const fam = String(w.os).split(" ")[0];
      if (!byOs.has(fam)) byOs.set(fam, w);
    }
    chosen = [...byOs.values()];
  }
  if (!chosen.length) die("no worker to run on: none is online with placement normal");
  const settings = await api("GET", "/api/settings").catch(() => undefined);
  const baselines = settings?.coordinator?.items?.find((i) => i.key === "perfBaselines")?.value ?? {};
  const commit = spawnSync("git", ["rev-parse", "--short=12", "HEAD"], { cwd: ROOT, encoding: "utf8" }).stdout.trim();
  const results = [];
  // One after another: two workers on the same hardware would slow each other.
  for (const w of chosen) {
    const before = (await api("GET", `/api/workers/${encodeURIComponent(w.workerId)}`)).load;
    const run = spawnSync(process.execPath, [cli, "run", ROOT, "--worker", w.workerId, "--type", "shell", "--action", "run", "--wait", "5", "--json", "--command", "npm ci --no-audit --no-fund --loglevel=error && npm run build && node scripts/perf-cli.mjs --measure --json"], { encoding: "utf8" });
    const id = run.stdout.match(/\bj-[0-9a-f]{10}\b/)?.[0];
    if (!id) die(`the job on ${w.workerId} wasn't submitted: ${(run.stderr || run.stdout).slice(0, 300)}`);
    let job;
    for (;;) {
      const r = spawnSync(process.execPath, [cli, "job", id, "--wait", "50", "--json"], { encoding: "utf8" });
      job = JSON.parse(r.stdout || "{}");
      if (r.status !== 3) break;
    }
    const logs = spawnSync(process.execPath, [cli, "logs", id], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).stdout;
    const line = logs.split(/\r?\n/).reverse().find((l) => l.startsWith(MARK));
    if (job.status !== "passed" || !line) {
      results.push({ workerId: w.workerId, jobId: id, error: `the job ${job.status ?? "failed"}${line ? "" : " without timings"}` });
      continue;
    }
    const m = JSON.parse(line.slice(MARK.length));
    m.targets = targets(m.ms);
    // Other jobs on the worker while this one ran: not comparable either.
    // (Before it was submitted, and after it ended: neither count includes this job.)
    const after = (await api("GET", `/api/workers/${encodeURIComponent(w.workerId)}`)).load;
    const others = Math.max(before?.running ?? 0, after?.running ?? 0);
    const comparable = m.busy <= BUSY && others === 0;
    const slower = comparable ? compare(m.ms, baselines[w.workerId]) : [];
    results.push({ workerId: w.workerId, jobId: id, ...m, otherJobs: others, comparable, baseline: baselines[w.workerId] ?? null, slower });
  }
  if (has("--baseline")) {
    const next = { ...baselines };
    for (const r of results) if (r.ms && r.comparable) next[r.workerId] = { at: new Date().toISOString(), commit, ms: r.ms };
    await api("PUT", "/api/settings/coordinator", { key: "perfBaselines", value: next });
  }
  if (has("--json")) console.log(JSON.stringify(results, null, 2));
  else
    for (const r of results) {
      if (r.error) {
        console.log(`${r.workerId}: ${r.error} (${r.jobId})`);
        continue;
      }
      console.log(`${r.workerId} (${r.os}, ${r.jobId}): ${!r.comparable ? `not comparable: the CPU was ${Math.round(r.busy * 100)}% busy${r.otherJobs ? ` with ${r.otherJobs} other job(s)` : ""}` : !r.baseline ? "no baseline yet" : r.slower.length ? `SLOWER: ${r.slower.map((s) => `${s.cmd} ${s.ms} ms, ${s.pct}% over ${s.baseline} ms`).join("; ")}` : "within 20% of its baseline"}`);
      console.log(table(r));
      for (const t of r.targets) console.log(`  ${t.ok ? "target met" : "target missed"}: ${t.what} (${t.ms} ms)`);
    }
  if (has("--baseline")) console.log(`saved ${results.filter((r) => r.ms && r.comparable).length} baseline(s) in the coordinator's perfBaselines setting`);
  process.exitCode = results.some((r) => r.error) ? 2 : results.some((r) => r.slower?.length) ? 1 : 0;
}

function die(msg) {
  console.error(`perf-cli: ${msg}`);
  process.exit(2);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (has("--measure"))
    measure().then(
      (r) => {
        // Short enough that maison logs shows it whole: the targets are worked out again from ms.
        if (has("--json")) console.log(MARK + JSON.stringify({ os: r.os, node: r.node, runs: r.runs, busy: r.busy, ms: r.ms }));
        else {
          console.log(`${r.os}, Node ${r.node}, ${r.runs} runs each, CPU ${Math.round(r.busy * 100)}% busy`);
          console.log(table(r));
          for (const t of r.targets) console.log(`  ${t.ok ? "target met" : "target missed"}: ${t.what} (${t.ms} ms)`);
        }
      },
      (e) => die(e.message),
    );
  else pool().catch((e) => die(e.message));
}
