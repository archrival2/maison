// Jobs can't see Maison's own credentials (environment allowlist), the worker's own git runs nothing a job left in a
// workspace, the local worker doesn't read the coordinator's config, and a worker told to run jobs under accounts of
// their own, which Maison no longer does, doesn't start.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { makeRepo, ROOT, shellJob, startCoordinator, startRealWorker, tmpDir, waitFor, waitJobs } from "../helpers.mjs";

const runner = await import(pathToFileURL(path.join(ROOT, "packages/worker/dist/runner.js")).href);
const W = await import(pathToFileURL(path.join(ROOT, "packages/worker/dist/workspace.js")).href);
const G = await import(pathToFileURL(path.join(ROOT, "packages/worker/dist/git.js")).href);
const job = (over = {}) => ({ jobId: "j-1", type: "shell", action: "run", timeoutSec: 60, source: { kind: "none" }, ...over });

test("jobs get an allowlist of the worker's environment, never MAISON_* or BUILDMESH_* (whatever jobEnv.pass says)", () => {
  const src = { PATH: "/bin", HOME: "/h", MAISON_ENROLLMENT_TOKEN: "mk_secret", BUILDMESH_TOKEN: "x", maison_home: "/d", SOME_SECRET: "s", JAVA_HOME: "/j", OCIO: "/o" };
  const e = runner.jobEnv("/c", job(), { src, pass: ["OCIO", "MAISON_*", "BUILDMESH_TOKEN"] });
  assert.equal(e.PATH, "/bin");
  assert.equal(e.JAVA_HOME, "/j", "toolchain variables pass");
  assert.equal(e.OCIO, "/o", "jobEnv.pass adds");
  assert.equal(e.SOME_SECRET, undefined, "no longer the worker's whole environment");
  for (const k of Object.keys(e)) assert.ok(!/^(MAISON|BUILDMESH)_/i.test(k) || ["MAISON_JOB_ID"].includes(k), `${k} passed`);
  assert.equal(e.MAISON_JOB_ID, "j-1", "the job's own id is the one Maison variable it gets");
  assert.equal(e.NUGET_PACKAGES, path.join("/c", "nuget/packages"), "caches under the given folder");
  const r = runner.allowedEnv(["MAISON_*", "BUILDMESH_*"], src);
  assert.deepEqual(Object.keys(r).filter((k) => /^(MAISON|BUILDMESH)_/i.test(k)), []);
});

test("a job takes the workspace with a warm copy when free, else another; a changed .git file is never followed", async () => {
  const repo = makeRepo();
  const root = tmpDir("bm-lp-ws-");
  const bare = path.join(tmpDir("bm-lp-bare-"), "r.git");
  spawnSync("git", ["clone", "-q", "--bare", repo.dir, bare]);
  const ws = new W.Workspaces(root, () => 2);
  const take = (project) => ws.acquire(bare, "r", repo.head(), { log: () => {}, project });
  const first = await take("other");
  const a = await take("mine");
  assert.deepEqual([first.slot, a.slot], [0, 1], "the first is busy: another");
  first.release(false);
  a.release(false);
  assert.equal(ws.preferredSlot("r", "mine"), 1, "the slot with this project's warm copy");
  assert.equal(W.worktreeGitDir(a.dir, bare), path.join(bare, "worktrees", "1"));
  // A job (its account can write the workspace) points .git somewhere it controls.
  const evil = tmpDir("bm-lp-evil-");
  fs.rmSync(path.join(a.dir, ".git")); // (Git for Windows marks .git hidden, and Windows won't overwrite a hidden file)
  fs.writeFileSync(path.join(a.dir, ".git"), `gitdir: ${evil}\n`);
  assert.equal(W.worktreeGitDir(a.dir, bare), undefined);
  const logs = [];
  const b = await ws.acquire(bare, "r", repo.head(), { log: (l) => logs.push(l), project: "mine" });
  assert.equal(b, undefined, "set aside, the job gets a fresh checkout");
  assert.match(logs.join("\n"), /\.git file was changed/);
});

test("the worker's own git runs no hooks and no fsmonitor a job could have left", () => {
  const repo = makeRepo({ "a.txt": "1\n" });
  const marker = path.join(tmpDir("bm-lp-hook-"), "ran");
  const hook = path.join(repo.dir, ".git", "hooks", "post-checkout");
  fs.writeFileSync(hook, `#!/bin/sh\necho ran > "${marker.replace(/\\/g, "/")}"\n`, { mode: 0o755 });
  spawnSync("git", ["-C", repo.dir, "checkout", "-q", "-b", "x"], { env: { ...process.env } });
  if (process.platform !== "win32") assert.ok(fs.existsSync(marker), "the hook runs for plain git (test is meaningful)");
  fs.rmSync(marker, { force: true });
  const r = spawnSync("git", ["-C", repo.dir, "checkout", "-q", "main"], { env: { ...process.env, ...G.WORKER_GIT_ENV } });
  assert.equal(r.status, 0, r.stderr?.toString());
  assert.ok(!fs.existsSync(marker), "not for the worker's git");
});

test("a worker's job gets none of Maison's variables but its own id", { timeout: 90_000 }, async () => {
  const co = await startCoordinator();
  const w = startRealWorker(co.url, { workerId: "lp-w", env: { MAISON_SECRET_SETTING: "do-not-leak" } });
  try {
    await waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === 1, { timeoutMs: 30_000, what: "worker" });
    const print = `node -e "console.log('ENV:'+Object.keys(process.env).filter(k=>/^(MAISON|BUILDMESH)_/i.test(k)).join(','))"`;
    const id = co.c.submitJob(shellJob({ kind: "git", url: makeRepo().dir, ref: "main" }, print)).id;
    const [j] = await waitJobs(co.c, [id], 60_000);
    const lines = co.c.getLogs(id, 0, 1000).lines;
    assert.equal(j.status, "passed", lines.join("\n"));
    assert.match(lines.filter((l) => !l.startsWith("[maison]")).find((l) => l.includes("ENV:")), /ENV:MAISON_JOB_ID\s*$/);
  } finally {
    await w.stop();
    await co.close();
  }
});

test("a worker whose settings still ask for job accounts doesn't start, and says why", () => {
  const home = tmpDir("bm-lp-old-");
  fs.mkdirSync(path.join(home, "config"));
  fs.writeFileSync(path.join(home, "config", "worker.json"), JSON.stringify({ workerId: "old", jobAccounts: { launcher: "service", slots: 2 } }));
  const env = { ...process.env, MAISON_HOME: home, MAISON_URL: "http://127.0.0.1:1" };
  delete env.MAISON_WORKER_CONFIG;
  const r = spawnSync(process.execPath, [path.join(ROOT, "packages/worker/dist/index.js"), "run"], { env, encoding: "utf8", timeout: 20_000, windowsHide: true });
  assert.equal(r.status, 78, r.stdout + r.stderr);
  assert.match(r.stderr, / error: worker couldn't start: .*worker\.json: jobAccounts: jobs no longer run under accounts of their own.*Delete this setting.*refusing to start/);
});

test("maison-worker init --from-local-coordinator is refused: the local worker pairs like any other", async () => {
  const home = tmpDir("bm-lp-init-");
  fs.mkdirSync(path.join(home, "config"));
  fs.writeFileSync(path.join(home, "config", "coordinator.json"), JSON.stringify({ enrollmentToken: "secret", port: 1 }));
  const r = await new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(ROOT, "packages/worker/dist/index.js"), "init", "--from-local-coordinator"], { env: { ...process.env, MAISON_HOME: home } });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => resolve({ code, out }));
  });
  assert.notEqual(r.code, 0);
  assert.match(r.out, /--from-local-coordinator is gone: pair/);
  assert.ok(!fs.existsSync(path.join(home, "config", "worker.json")));
});

test("a .git file that git and Maison could read differently is never followed: no filter in a job's own git folder runs", async () => {
  const repo = makeRepo({ "a.txt": "1\n" });
  const base = tmpDir("bm-lp-link-");
  const bare = path.join(base, "r.git");
  spawnSync("git", ["clone", "-q", "--bare", repo.dir, bare]);
  const ran = path.join(base, "ran").replaceAll("\\", "/");
  const real = (dir) => path.join(bare, "worktrees", path.basename(dir)).replaceAll("\\", "/");
  const forged = {
    "a second line": (dir, evil) => `gitdir: ${evil}\ngitdir: ${real(dir)}\n`,
    "a line before": (dir) => `x\ngitdir: ${real(dir)}\n`,
    "a way through a folder of the job": (dir) => `gitdir: ${dir.replaceAll("\\", "/")}/link/../../../../r.git/worktrees/${path.basename(dir)}\n`,
    "another workspace's": () => `gitdir: ${path.join(bare, "worktrees", "other").replaceAll("\\", "/")}\n`,
  };
  spawnSync("git", ["--git-dir", bare, "worktree", "add", "-q", "--detach", path.join(base, "other"), "main"]);
  for (const [what, text] of Object.entries(forged)) {
    const ws = new W.Workspaces(path.join(base, "ws"), () => 1);
    const a = await ws.acquire(bare, "r", repo.head(), { log: () => {} });
    const evil = path.join(a.dir, "evil").replaceAll("\\", "/");
    spawnSync("git", ["clone", "-q", "--bare", repo.dir, evil]);
    spawnSync("git", ["--git-dir", evil, "config", "filter.x.smudge", `touch '${ran}'; cat`]);
    fs.mkdirSync(path.join(evil, "info"), { recursive: true });
    fs.writeFileSync(path.join(evil, "info", "attributes"), "* filter=x\n");
    fs.rmSync(path.join(a.dir, "a.txt"));
    fs.rmSync(path.join(a.dir, ".git"));
    fs.writeFileSync(path.join(a.dir, ".git"), text(a.dir, evil));
    a.release(false);
    assert.equal(W.worktreeGitDir(a.dir, bare), undefined, what);
    assert.equal(await ws.acquire(bare, "r", repo.head(), { log: () => {} }), undefined, `${what}: a fresh checkout instead`);
    assert.ok(!fs.existsSync(ran), `${what}: the filter ran`);
  }
});

test("a step's marker is a file of the workspace, never written through a link a job left", { skip: process.platform === "win32" && "links need a right there" }, async () => {
  const dir = tmpDir("bm-lp-marker-");
  const co = path.join(dir, "co");
  const out = path.join(dir, "outside");
  for (const d of [co, out]) fs.mkdirSync(d);
  const victim = path.join(out, "victim");
  fs.writeFileSync(victim, "mine");
  const go = (cmd, file) => runner.runSteps({ job: job(), steps: [{ name: "install", cmd, marker: { file, value: "v1" } }], cwd: path.join(co), root: co, env: { PATH: process.env.PATH }, resultsDir: dir, emit: () => {} }).done;
  const m = path.join(co, "nm", ".maison-install");
  assert.equal((await go(`mkdir -p nm && ln -s ${victim} nm/.maison-install`, m)).status, "passed");
  assert.equal(fs.readFileSync(victim, "utf8"), "mine");
  assert.equal(fs.readFileSync(m, "utf8"), "v1\n", "the marker is still there for the next job");
  assert.ok(!fs.lstatSync(m).isSymbolicLink());
  assert.equal((await go(`rm -rf nm && ln -s ${out} nm`, m)).status, "passed");
  assert.deepEqual(fs.readdirSync(out), ["victim"], "its folder is a link out of the checkout: no marker");
  // The same with the checkout itself, and with a link that was there before the step.
  fs.mkdirSync(path.join(out, "nm", ".maison-install"), { recursive: true });
  assert.equal((await go(`true`, m)).status, "passed");
  assert.equal((await go(`cd .. && mv co old && ln -s ${out} co`, m)).status, "passed");
  assert.ok(fs.statSync(path.join(out, "nm", ".maison-install")).isDirectory(), "the checkout became a link: no marker");
});

