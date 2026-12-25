// Warm workspaces. A worker reuses a checkout per (repo, slot) at a stable path: ignored build outputs
// and node_modules survive, unchanged files keep their timestamps, the install is skipped when nothing it depends on
// changed, untracked files go. `clean` (and a job cut short) gives a clean one; a workspace git cannot update falls
// back to a fresh checkout; MAISON_WARM_WORKSPACES=0 turns it off. Warm and clean runs give the same verdicts.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { addWorktree } from "../../packages/worker/dist/git.js";
import { cliPush, makeRepo, startCoordinator, rmQuiet, startRealWorker, tmpDir, waitFor, waitJobs } from "../helpers.mjs";

const CHECK = `
const fs = require("fs");
const probe = { out: fs.existsSync("out/built"), nm: fs.existsSync("node_modules/dep/index.js"), stray: fs.existsSync("stray.txt"),
  mtime: fs.statSync("lib.js").mtimeMs, cwd: process.cwd() };
console.log("MAISON-PROBE " + JSON.stringify(probe));
fs.mkdirSync("out", { recursive: true });
fs.writeFileSync("out/built", "x");
fs.writeFileSync("stray.txt", "left behind by the job");
if (Number(process.env.SLOW_MS)) setTimeout(() => {}, Number(process.env.SLOW_MS));
process.exitCode = require("./lib.js") === 1 ? 0 : 1;
`;

function probeRepo() {
  const r = makeRepo({
    "package.json": JSON.stringify({ name: "probe", version: "1.0.0", scripts: { test: "node check.js" }, dependencies: { dep: "file:./dep" } }),
    "dep/package.json": JSON.stringify({ name: "dep", version: "1.0.0" }),
    "dep/index.js": "module.exports = 1;\n",
    ".gitignore": "node_modules/\nout/\n",
    "check.js": CHECK,
    "lib.js": "module.exports = 1;\n",
    "README.md": "probe\n",
  });
  lock(r.dir);
  return r;
}

/** A committed lockfile, as real projects have (installs are then `npm ci`). */
function lock(dir) {
  const r = spawnSync("npm", ["install", "--package-lock-only", "--no-audit", "--no-fund"], { cwd: dir, encoding: "utf8", shell: process.platform === "win32" });
  assert.equal(r.status, 0, r.stderr);
  spawnSync("git", ["add", "-A"], { cwd: dir });
  commit(dir);
}

const commit = (dir) => spawnSync("git", ["commit", "-qam", "edit"], { cwd: dir, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });

async function pool(t, opts = {}) {
  const co = await startCoordinator();
  const w = startRealWorker(co.url, { workerId: "warm-w", maxJobs: opts.maxJobs ?? 1, env: opts.env ?? {} });
  t.after(async () => {
    await w.stop();
    await co.close();
  });
  await waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === 1, { timeoutMs: 15_000, what: "worker online" });
  const api = async (method, p, body) => {
    const r = await fetch(co.url + p, { method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
    return r.json();
  };
  /** Push `dir` and run its tests; the job view, its log text and the probe it printed. */
  const run = async (dir, extra = {}) => {
    const { bundleId } = await cliPush(co.url, dir);
    const j = await api("POST", "/api/jobs", { bundleId, type: "node", action: "test", ...extra });
    await waitJobs(co.c, [j.jobId], 60_000);
    return view(j.jobId);
  };
  const view = async (id) => {
    const v = await api("GET", `/api/jobs/${id}`);
    const log = (await api("GET", `/api/jobs/${id}/logs?offset=0&limit=2000&budget=0`)).lines.join("\n");
    const m = log.match(/MAISON-PROBE (\{.*\})/);
    return { ...v, log, probe: m ? JSON.parse(m[1]) : undefined };
  };
  return { co, w, api, run, view };
}

test("warm workspace: outputs and node_modules kept, install skipped, timestamps of unchanged files kept, untracked files removed", async (t) => {
  const { run } = await pool(t);
  const repo = probeRepo();

  const a = await run(repo.dir);
  assert.equal(a.status, "passed", a.log);
  assert.equal(a.workspace, "clean", "a new workspace");
  assert.deepEqual([a.probe.out, a.probe.nm, a.probe.stray], [false, true, false]);
  assert.match(a.log, /\$ npm ci/);
  assert.ok(a.probe.cwd.endsWith(path.join("ws", path.basename(repo.dir), "0")), `a stable path per repo and slot: ${a.probe.cwd}`);

  const b = await run(repo.dir);
  assert.equal(b.status, "passed", b.log);
  assert.equal(b.workspace, "warm");
  assert.equal(b.probe.cwd, a.probe.cwd);
  assert.equal(b.probe.out, true, "ignored build output survived");
  assert.equal(b.probe.nm, true);
  assert.equal(b.probe.stray, false, "untracked file the last job left was removed");
  assert.match(b.log, /skipped install: dependencies unchanged/);
  assert.doesNotMatch(b.log, /\$ npm ci/);

  // Another file changes: lib.js is not rewritten (MSBuild and friends go by timestamps).
  fs.appendFileSync(path.join(repo.dir, "README.md"), "more\n");
  commit(repo.dir);
  const c = await run(repo.dir);
  assert.equal(c.status, "passed", c.log);
  assert.equal(c.probe.mtime, b.probe.mtime, "unchanged file kept its timestamp");

  // A dependency change installs again.
  fs.writeFileSync(path.join(repo.dir, "dep/package.json"), JSON.stringify({ name: "dep", version: "1.0.1" }));
  lock(repo.dir);
  const d = await run(repo.dir);
  assert.equal(d.status, "passed", d.log);
  assert.match(d.log, /\$ npm ci/);

  // The verdict follows the code, warm or clean.
  fs.writeFileSync(path.join(repo.dir, "lib.js"), "module.exports = 2;\n");
  const e = await run(repo.dir);
  assert.equal(e.status, "failed");
  assert.equal(e.workspace, "warm");
  const f = await run(repo.dir, { clean: true });
  assert.equal(f.status, "failed");
  assert.equal(f.workspace, "clean");
  assert.deepEqual([f.probe.out, f.probe.stray], [false, false], "clean: ignored files gone too");
  assert.match(f.log, /\$ npm ci/);
  fs.writeFileSync(path.join(repo.dir, "lib.js"), "module.exports = 1;\n");
  assert.equal((await run(repo.dir)).status, "passed");
});

test("warm workspace: the project's own postinstall runs although the install is skipped; a patch or .npmrc change installs again", async (t) => {
  const { run } = await pool(t);
  const repo = probeRepo();
  const pkg = JSON.parse(fs.readFileSync(path.join(repo.dir, "package.json"), "utf8"));
  // As "prisma generate" does: a file made from another one, kept in an ignored folder.
  pkg.scripts.postinstall = "node generate.js";
  pkg.scripts.test = 'node -e "process.exit(+require(\'./out/made.js\'))"';
  fs.writeFileSync(path.join(repo.dir, "package.json"), JSON.stringify(pkg));
  fs.writeFileSync(path.join(repo.dir, "generate.js"), `const fs = require("fs"); fs.mkdirSync("out", { recursive: true }); fs.writeFileSync("out/made.js", "module.exports = " + fs.readFileSync("schema.txt", "utf8"));`);
  fs.writeFileSync(path.join(repo.dir, "schema.txt"), "0");
  lock(repo.dir);
  assert.equal((await run(repo.dir)).status, "passed");
  fs.writeFileSync(path.join(repo.dir, "schema.txt"), "1");
  commit(repo.dir);
  const b = await run(repo.dir);
  assert.match(b.log, /skipped install: dependencies unchanged/);
  assert.equal(b.status, "failed", b.log);
  fs.writeFileSync(path.join(repo.dir, "schema.txt"), "0");
  fs.mkdirSync(path.join(repo.dir, "patches"));
  fs.writeFileSync(path.join(repo.dir, "patches/dep.patch"), "x");
  lock(repo.dir);
  const c = await run(repo.dir);
  assert.equal(c.status, "passed", c.log);
  assert.match(c.log, /\$ npm ci/);
});

test("a job cut short leaves a workspace that is cleaned next time; a workspace git cannot update falls back to a fresh checkout", async (t) => {
  const { co, w, api, run, view } = await pool(t);
  const repo = probeRepo();
  assert.equal((await run(repo.dir)).status, "passed");

  const { bundleId } = await cliPush(co.url, repo.dir);
  const slow = await api("POST", "/api/jobs", { bundleId, type: "node", action: "test", env: { SLOW_MS: "30000" } });
  await waitFor(async () => /MAISON-PROBE/.test((await view(slow.jobId)).log), { timeoutMs: 20_000, what: "slow job running" });
  await api("POST", `/api/jobs/${slow.jobId}/cancel`);
  await waitJobs(co.c, [slow.jobId], 20_000);
  const next = await run(repo.dir);
  assert.equal(next.status, "passed", next.log);
  assert.equal(next.workspace, "clean");
  assert.match(next.log, /cleaned \(the last job in it was cut short\)/);
  assert.equal(next.probe.out, false);

  // Break the workspace: git cannot use it, so the job runs in a fresh checkout and the slot is rebuilt next time.
  const ws = path.join(w.home, "worker", "ws", path.basename(repo.dir), "0");
  fs.rmSync(path.join(ws, ".git")); // (Git for Windows marks .git hidden, and Windows won't overwrite a hidden file)
  fs.writeFileSync(path.join(ws, ".git"), "gitdir: /nonexistent/maison-test\n");
  const fresh = await run(repo.dir);
  assert.equal(fresh.status, "passed", fresh.log);
  assert.equal(fresh.workspace, "fresh");
  assert.match(fresh.log, /unusable .*using a fresh checkout/);
  // Set aside for maintenance; the worker's startup maintenance (3 s after it starts) may already have removed it.
  assert.ok(fs.readdirSync(path.dirname(ws)).some((n) => n.startsWith("0.broken-")) || /maintenance: removed broken workspace .*[/\\]0\.broken-/.test(w.log()), "set aside for maintenance");
  const rebuilt = await run(repo.dir);
  assert.equal(rebuilt.workspace, "clean");
  assert.equal(rebuilt.status, "passed");
});

test("concurrent jobs of one repo get their own workspaces", async (t) => {
  const { co, api, view } = await pool(t, { maxJobs: 2 });
  const repo = probeRepo();
  const { bundleId } = await cliPush(co.url, repo.dir);
  const ids = await Promise.all([0, 1].map(() => api("POST", "/api/jobs", { bundleId, type: "node", action: "test", env: { SLOW_MS: "1500" } }).then((j) => j.jobId)));
  await waitJobs(co.c, ids, 60_000);
  const vs = await Promise.all(ids.map(view));
  assert.deepEqual(vs.map((v) => v.status), ["passed", "passed"]);
  assert.deepEqual(vs.map((v) => path.basename(v.probe.cwd)).sort(), ["0", "1"]);
});

test("warm workspaces off: every job gets a fresh checkout", async (t) => {
  const { run } = await pool(t, { env: { MAISON_WARM_WORKSPACES: "0" } });
  const repo = probeRepo();
  const a = await run(repo.dir);
  const b = await run(repo.dir);
  assert.deepEqual([a.workspace, b.workspace], ["fresh", "fresh"]);
  assert.equal(b.probe.out, false);
  assert.match(b.probe.cwd, /[/\\]jobs[/\\]j-[0-9a-f]+[/\\]src$/);
});

test("warm and clean runs give the same verdicts over alternating edits", async (t) => {
  const { run } = await pool(t);
  const repo = probeRepo();
  const verdicts = [];
  for (let i = 0; i < 6; i++) {
    fs.writeFileSync(path.join(repo.dir, "lib.js"), `module.exports = ${i % 3 === 1 ? 2 : 1};\n// round ${i}\n`);
    if (i % 2) fs.appendFileSync(path.join(repo.dir, "README.md"), `round ${i}\n`);
    const warm = await run(repo.dir);
    const clean = await run(repo.dir, { clean: true });
    verdicts.push([i, warm.status, clean.status]);
    assert.deepEqual([warm.workspace, clean.workspace], [i === 0 ? "clean" : "warm", "clean"]);
    assert.equal(warm.status, clean.status, `round ${i}: warm ${warm.status}, clean ${clean.status}`);
    assert.equal(warm.status, i % 3 === 1 ? "failed" : "passed");
  }
});

test("a worker that dies in the middle of a job: its half-written outputs aren't built on", async () => {
  const { Workspaces } = await import("../../packages/worker/dist/workspace.js");
  const repo = makeRepo({ "a.txt": "1", ".gitignore": "bin/\n" });
  const root = tmpDir("bm-ws-");
  const bare = path.join(root, "r.git");
  assert.equal(spawnSync("git", ["clone", "-q", "--bare", repo.dir, bare]).status, 0);
  const acquire = () => new Workspaces(path.join(root, "ws"), () => 1).acquire(bare, "r", repo.head(), { log: () => {} });
  const half = (w) => path.join(w.dir, "bin", "half");
  for (const what of ["new", "used before"]) {
    const w = await acquire();
    fs.mkdirSync(path.dirname(half(w)), { recursive: true });
    fs.writeFileSync(half(w), "half");
    const next = await acquire(); // another worker process: the first one never released it
    assert.equal(next.kind, "clean", what);
    assert.ok(!fs.existsSync(half(next)), what);
    // One that ended well is kept warm.
    fs.mkdirSync(path.dirname(half(next)), { recursive: true });
    fs.writeFileSync(half(next), "whole");
    next.release(false);
    const warm = await acquire();
    assert.equal(warm.kind, "warm", what);
    assert.ok(fs.existsSync(half(warm)), what);
    warm.release(false);
  }
  rmQuiet(root);
});

test("a checkout that was stopped half way, and is still locked by git, doesn't stop the next one in its folder", async () => {
  const r = makeRepo({ "a.txt": "a" });
  const at = tmpDir("bm-lock-");
  try {
    const bare = path.join(at, "bare.git"), dir = path.join(at, "w");
    const git = (...a) => spawnSync("git", a, { encoding: "utf8" }).stdout.trim();
    git("clone", "-q", "--bare", r.dir, bare);
    const sha = git("--git-dir", bare, "rev-parse", "HEAD");
    await addWorktree(bare, dir, sha);
    fs.writeFileSync(path.join(bare, "worktrees", "w", "locked"), "initializing\n"); // (as git leaves it)
    rmQuiet(dir);
    await addWorktree(bare, dir, sha);
    assert.equal(fs.readFileSync(path.join(dir, "a.txt"), "utf8"), "a");
  } finally {
    rmQuiet(at);
    rmQuiet(r.dir);
  }
});
