#!/usr/bin/env node
// Maison's acceptance suite: black-box checks of a running pool through its CLI, REST and MCP endpoints only.
//
//   node acceptance/run.mjs [--url URL] [--only a,b] [--skip a,b] [--list] [--temp-workers] [--agents claude,codex]
//   node acceptance/run.mjs --local [--only ...]
//
// The pool: --url (or MAISON_URL, or the CLI's own config: `maison login` / `maison config`). Its key and pinned
// certificate are the CLI's. No machine is named: each check picks workers from the pool's own list by OS, tools and
// placement, and is skipped, saying why, when the pool has nothing that fits (one machine, no .NET, no Mac ...).
//
// --local: a pool of its own on this machine, as a new install sets one up (keys and HTTPS on): a coordinator in a
// temporary folder on a free port, an owner key, a worker that joins with a code; everything removed afterwards.
//
// --temp-workers: checks that start short-lived workers of their own on this machine and join them to the pool
// (frozen worker, brand-new worker, pinned-offline); needs a key that may make join codes. Always on with --local.
// --agents: the agent fix-loop check, with these coding agents (they must be signed in on the pool; it costs).
//
// Exit code: 0 every check that ran passed, 1 a check failed, 2 the suite could not start.
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Ctx, ROOT, CLI, WORKER, COORDINATOR, sleep, tmp } from "./lib.mjs";

const argv = process.argv.slice(2);
const flag = (f) => argv.includes(f);
const val = (f) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : undefined);
const list = (f) => (val(f) ?? "").split(",").filter(Boolean);
const opts = { local: flag("--local"), tempWorkers: flag("--temp-workers"), agents: list("--agents"), only: list("--only"), skip: list("--skip") };

// ---------- the checks ----------
const checks = [];
for (const f of fs.readdirSync(path.join(ROOT, "acceptance/checks")).filter((f) => f.endsWith(".mjs")).sort()) {
  const m = await import(pathToFileURL(path.join(ROOT, "acceptance/checks", f)).href);
  for (const c of m.default) checks.push({ ...c, file: f });
}
if (flag("--list")) {
  for (const c of checks) console.log(`${c.id.padEnd(22)} ${c.title}${c.local === false ? "  (not in --local)" : ""}`);
  process.exit(0);
}
if (!fs.existsSync(CLI)) {
  console.error("build first: npm ci && npm run build");
  process.exit(2);
}

const work = tmp("maison-acceptance-");
const stops = [];
let url, token, pin;
const env = { ...process.env };
delete env.NODE_TEST_CONTEXT;

async function freePort() {
  return new Promise((res) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
  });
}

/** A pool of its own: coordinator (keys and HTTPS, as installed) and one worker that joins with a code. */
async function startLocalPool() {
  const coHome = path.join(work, "coordinator");
  const cliHome = path.join(work, "cli");
  fs.mkdirSync(coHome);
  fs.mkdirSync(cliHome);
  const coEnv = { ...env, MAISON_HOME: coHome };
  execFileSync(process.execPath, [COORDINATOR, "init"], { env: coEnv, stdio: "pipe" });
  const cfgFile = path.join(coHome, "config/coordinator.json");
  const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
  const port = await freePort();
  // As installed, but only on this machine: loopback, no mDNS; a short pinned-offline grace so that check is quick.
  Object.assign(cfg, { host: "127.0.0.1", port, publicUrl: `https://127.0.0.1:${port}`, mdns: false, pinnedOfflineGraceSec: 30 });
  // Its own sample repositories are trusted, as an owner trusts their own code (a new install sandboxes the rest; the
  // sandboxed-build check asks for the sandbox itself).
  cfg.sandbox = { ...cfg.sandbox, trustedRepos: ["accept-*"] };
  fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
  const key = execFileSync(process.execPath, [COORDINATOR, "key", "create", "acceptance", "--scopes", "owner"], { env: coEnv, encoding: "utf8" }).trim().split(/\s+/).pop();
  const co = spawn(process.execPath, [COORDINATOR, "run"], { env: { ...coEnv, MAISON_LOG_FILE: path.join(coHome, "coordinator.log") }, stdio: "ignore" });
  stops.push(() => co.kill("SIGKILL"));
  url = `https://127.0.0.1:${port}`;
  Object.assign(env, { MAISON_HOME: cliHome, MAISON_URL: url });
  delete env.MAISON_TOKEN;
  // The CLI, configured as a user would: the address and the key; the certificate is pinned on first use.
  // (A busy machine can take a while to start it: up to 2 minutes.)
  let ready = false;
  for (const end = Date.now() + 120_000; !ready && Date.now() < end; ) {
    ready = spawnQuiet([CLI, "config", "--url", url, "--token-stdin"], key) === 0 && spawnQuiet([CLI, "whoami"]) === 0;
    if (!ready) await sleep(500);
  }
  if (!ready) throw new Error(`the local coordinator did not answer within 2 minutes (log: ${path.join(coHome, "coordinator.log")})`);
  const code = execFileSync(process.execPath, [CLI, "join-code", "--uses", "20", "--expires", "180"], { env, encoding: "utf8" }).trim();
  const wHome = path.join(work, "worker");
  fs.mkdirSync(wHome);
  const wEnv = { ...env, MAISON_HOME: wHome, MAISON_LOG_FILE: path.join(wHome, "worker.log") };
  execFileSync(process.execPath, [WORKER, "init", "--url", url, "--join", code, "--id", "local-1", "--max-jobs", "2"], { env: wEnv, stdio: "pipe" });
  // ACCEPT_FIND_TOOLS=0: the worker doesn't look for installed tools (Blender, FFmpeg, ...): quicker, for checks
  // that don't need them.
  if (process.env.ACCEPT_FIND_TOOLS === "0") {
    const f = path.join(wHome, "config/worker.json");
    fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, "utf8")), findTools: false }, null, 2));
  }
  const w = spawn(process.execPath, [WORKER, "run"], { env: wEnv, stdio: "ignore" });
  stops.push(() => w.kill("SIGKILL"));
  // The checks start once it is online (up to 3 minutes on a busy machine).
  let online = false;
  for (const end = Date.now() + 180_000; !online && Date.now() < end; ) {
    try {
      online = JSON.parse(execFileSync(process.execPath, [CLI, "workers", "--json"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })).some?.((x) => x.workerId === "local-1" && x.online);
    } catch {}
    if (!online) await sleep(1000);
  }
  if (!online) throw new Error(`the local worker did not come online within 3 minutes (log: ${path.join(wHome, "worker.log")})`);
  return { coHome, coEnv, co, key };
}
function spawnQuiet(a, input) {
  try {
    execFileSync(process.execPath, a, { env, input, stdio: ["pipe", "pipe", "pipe"] });
    return 0;
  } catch (e) {
    return e.status ?? 1;
  }
}

let local;
try {
  if (opts.local) local = await startLocalPool();
  else if (val("--url")) env.MAISON_URL = val("--url");
  // The CLI's own address, key and pinned certificate, trusted in this process too (fetch and WebSocket).
  if (env.MAISON_HOME) process.env.MAISON_HOME = env.MAISON_HOME;
  if (env.MAISON_URL) process.env.MAISON_URL = env.MAISON_URL;
  const core = await import(pathToFileURL(path.join(ROOT, "packages/cli/dist/core.js")).href);
  // coordinatorUrl() checks the pinned key and trusts the coordinator's CA for this process.
  url = await core.coordinatorUrl();
  token = core.clientConfig().token;
  pin = core.clientConfig().coordinatorPin;
  url = url.replace(/\/+$/, "");
  env.MAISON_URL = url;
} catch (e) {
  console.error(`acceptance: cannot reach the pool: ${e.message}`);
  for (const s of stops) s();
  process.exit(2);
}

const ctx = new Ctx({ url, token, env, work, opts });
ctx.local = local;
ctx.pin = pin;
console.log(`Maison acceptance against ${url}${opts.local ? " (a local pool of its own)" : ""}`);
if (opts.local) {
  for (let i = 0; i < 120 && !(await ctx.online()).length; i++) await sleep(1000);
}
const ws = await ctx.online();
console.log(`${ws.length} worker(s) online: ${[...new Set(ws.map((w) => w.os))].join(", ") || "none"}\n`);

const t0 = Date.now();
for (const c of checks) {
  if (opts.only.length && !opts.only.includes(c.id)) continue;
  if (opts.skip.includes(c.id)) continue;
  ctx.current = c.id;
  if (opts.local && c.local === false) {
    ctx.skip(c.title, "not with --local (needs a real pool)");
    continue;
  }
  const started = Date.now();
  try {
    const why = c.needs ? await c.needs(ctx) : undefined;
    if (why) ctx.skip(c.title, why);
    else await c.run(ctx);
  } catch (e) {
    const cause = e.cause ? ` (${e.cause.code ?? ""} ${e.cause.message ?? e.cause})` : "";
    ctx.check(`${c.title}: ran to the end`, false, (e.stack?.split("\n").slice(0, 3).join(" | ") ?? e.message) + cause);
  } finally {
    for (const f of ctx.cleanups.splice(0)) {
      try {
        await f();
      } catch {}
    }
  }
  const sec = (Date.now() - started) / 1000;
  if (sec > 5) ctx.note(`${sec.toFixed(0)} s`);
}

for (const s of stops) s();
// ACCEPT_KEEP=1 keeps the work folder (sample repositories, a local pool's data and logs) for a look afterwards.
if (process.env.ACCEPT_KEEP) console.log(`kept: ${work}`);
else fs.rmSync(work, { recursive: true, force: true, maxRetries: 5 });
const ran = ctx.results.filter((r) => r.ok !== "skip" && r.ok !== "known");
const failed = ran.filter((r) => !r.ok);
const skipped = ctx.results.filter((r) => r.ok === "skip").length;
const known = ctx.results.filter((r) => r.ok === "known");
console.log(`\n${ran.length - failed.length}/${ran.length} passed, ${skipped} skipped${known.length ? `, ${known.length} known failure(s)` : ""}, in ${Math.round((Date.now() - t0) / 1000)} s`);
for (const k of known) console.log(`KNOWN  [${k.check}] ${k.name}: ${k.issue}`);
for (const f of failed) console.log(`FAILED [${f.check}] ${f.name}`);
if (val("--report")) fs.writeFileSync(val("--report"), JSON.stringify({ url, local: opts.local, results: ctx.results }, null, 2));
process.exit(failed.length ? 1 : 0);
