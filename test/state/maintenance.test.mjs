// Worker disk hygiene. Stale job folders go (running ones and recent kept failures stay); idle and broken
// workspaces go, in-use ones never; unused warm clones go, old snapshot refs are dropped; package caches are cut
// back under their cap, oldest entries first; low disk frees workspaces at once; the sizes are reported.
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { ROOT, tmpDir } from "../helpers.mjs";

const { maintain, sweepJobDirs, LAST_USED } = await import(pathToFileURL(path.join(ROOT, "packages/worker/dist/maintenance.js")).href);
const { Workspaces } = await import(pathToFileURL(path.join(ROOT, "packages/worker/dist/workspace.js")).href);

const DAY = 24 * 3600_000;
const NOW = Date.parse("2026-12-15T12:00:00Z");
const ago = (ms) => new Date(NOW - ms);

function setup() {
  const home = tmpDir("bm-maint-");
  const d = { jobs: path.join(home, "jobs"), repos: path.join(home, "repos"), cache: path.join(home, "cache"), ws: path.join(home, "ws") };
  for (const p of Object.values(d)) fs.mkdirSync(p, { recursive: true });
  return { home, ...d };
}
function file(p, bytes = 10, mtime) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, Buffer.alloc(bytes));
  if (mtime) fs.utimesSync(p, mtime, mtime);
}
const touchDir = (p, mtime) => fs.utimesSync(p, mtime, mtime);
const opts = (d, workspaces, over = {}) => ({
  jobsDir: d.jobs,
  reposDir: d.repos,
  cacheDir: d.cache,
  workspaces,
  running: () => new Set(),
  keepFailedJobDirs: false,
  cacheMaxMB: 1,
  diskFreeMB: () => 100_000,
  lowDiskMB: 100,
  log: () => {},
  now: () => NOW,
  ...over,
});

test("stale job folders are swept; running jobs and recent kept failures stay", async () => {
  const d = setup();
  for (const [id, age] of [["j-running", 3 * DAY], ["j-running.sandbox", 3 * DAY], ["j-old", 3 * DAY], ["j-old.sandbox", 3 * DAY], ["j-recent", 3600_000]]) {
    file(path.join(d.jobs, id, "src", "x"));
    touchDir(path.join(d.jobs, id), ago(age));
  }
  const running = () => new Set(["j-running"]);
  await sweepJobDirs({ jobsDir: d.jobs, running, keepFailedJobDirs: true, log: () => {}, now: () => NOW });
  assert.deepEqual(fs.readdirSync(d.jobs).sort(), ["j-recent", "j-running", "j-running.sandbox"]);
  await sweepJobDirs({ jobsDir: d.jobs, running, keepFailedJobDirs: false, log: () => {}, now: () => NOW });
  assert.deepEqual(fs.readdirSync(d.jobs).sort(), ["j-running", "j-running.sandbox"]);
});

test("a sandboxed repository's cache is cut package by package too, the oldest first", async () => {
  const d = setup();
  const pkgs = path.join(d.cache, "sandboxed", "repo", "nuget", "packages");
  for (const [i, age] of [[0, 30], [1, 20], [2, 1]]) {
    file(path.join(pkgs, `pkg${i}`, "1.0.0", "lib.dll"), 600 * 1024);
    touchDir(path.join(pkgs, `pkg${i}`), ago(age * DAY));
  }
  // A job that came since the pass began may be reading any of them.
  await maintain(opts(d, new Workspaces(d.ws, () => 2), { running: () => new Set(["j-1"]) }));
  assert.equal(fs.readdirSync(pkgs).length, 3);
  await maintain(opts(d, new Workspaces(d.ws, () => 2)));
  assert.deepEqual(fs.readdirSync(pkgs), ["pkg2"]);
});

test("idle, broken and (low disk) least recently used workspaces go, never one in use; caches cut under the cap; sizes reported", async () => {
  const d = setup();
  const ws = new Workspaces(d.ws, () => 2);
  const slot = (repo, n, lastUsed) => {
    const dir = path.join(d.ws, repo, String(n));
    file(path.join(dir, "bin", "out.dll"), 1000);
    fs.writeFileSync(`${dir}.json`, JSON.stringify({ lastUsed }));
    return dir;
  };
  const idle = slot("a", 0, NOW - 8 * DAY);
  const recent = slot("a", 1, NOW - DAY);
  const busy = slot("b", 0, NOW - 9 * DAY);
  const broken = path.join(d.ws, "b", "1.broken-123");
  file(path.join(broken, "x"));
  assert.equal(ws.reserve("b", "0"), true, "a job has b/0");

  // Caches: 3 NuGet packages of ~600 KB, the oldest changed longest ago; cap 1 MB -> cut to 0.8 MB.
  for (const [i, age] of [[0, 30], [1, 20], [2, 1]]) {
    const p = path.join(d.cache, "nuget", "packages", `pkg${i}`);
    file(path.join(p, "1.0.0", "lib.dll"), 600 * 1024);
    touchDir(p, ago(age * DAY));
  }

  const usage = await maintain(opts(d, ws));
  assert.equal(fs.existsSync(idle), false, "unused for 8 days");
  assert.equal(fs.existsSync(recent), true);
  assert.equal(fs.existsSync(busy), true, "in use: never removed");
  assert.equal(fs.existsSync(broken), false);
  assert.deepEqual(fs.readdirSync(path.join(d.cache, "nuget", "packages")).sort(), ["pkg2"], "oldest packages dropped until under 80% of the cap");
  assert.equal(usage.cacheMB, 1);
  assert.equal(typeof usage.workspacesMB, "number");
  assert.equal(usage.measuredAt, new Date(NOW).toISOString());

  // Low disk: recently used workspaces go too (not the one in use).
  await maintain(opts(d, ws, { diskFreeMB: () => 50 }));
  assert.equal(fs.existsSync(recent), false);
  assert.equal(fs.existsSync(busy), true);
});

test("warm clones unused for 30 days go with their workspaces; old snapshot refs beyond the newest 50 are dropped", async () => {
  const d = setup();
  const ws = new Workspaces(d.ws, () => 1);
  const g = (...a) => spawnSync("git", a, { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  const mkBare = (name, used) => {
    const bare = path.join(d.repos, `${name}.git`);
    g("init", "-q", "--bare", bare);
    fs.writeFileSync(path.join(bare, LAST_USED), "");
    fs.utimesSync(path.join(bare, LAST_USED), used, used);
    return bare;
  };
  const stale = mkBare("stale", ago(40 * DAY));
  file(path.join(d.ws, "stale", "0", "x"));
  fs.writeFileSync(path.join(d.ws, "stale", "0.json"), JSON.stringify({ lastUsed: NOW - DAY }));
  const live = mkBare("live", ago(DAY));
  // 55 snapshot refs, committed 60 days ago: the newest 50 stay.
  const work = tmpDir("bm-maint-src-");
  g("-C", work, "init", "-q");
  for (let i = 0; i < 55; i++) {
    const at = new Date(NOW - 60 * DAY + i * 1000).toISOString();
    spawnSync("git", ["-C", work, "commit", "-q", "--allow-empty", "-m", `c${i}`], { env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_COMMITTER_DATE: at, GIT_AUTHOR_DATE: at } });
    g("-C", work, "push", "-q", live, `HEAD:refs/maison/h/${i}`);
  }
  await maintain(opts(d, ws));
  assert.equal(fs.existsSync(stale), false, "unused 40 days");
  assert.equal(fs.existsSync(path.join(d.ws, "stale", "0")), false, "its workspaces too");
  assert.equal(fs.existsSync(live), true);
  const refs = g("--git-dir", live, "for-each-ref", "--format=%(refname)", "refs/maison/").stdout.trim().split("\n");
  assert.equal(refs.length, 50);
  assert.ok(!refs.includes("refs/maison/h/0") && refs.includes("refs/maison/h/54"), "the oldest went");
});

test("over two simulated weeks: caches stay under the cap, old workspaces and job folders go, low disk is relieved", async () => {
  // Time-compressed: a pass every 6 simulated hours for 14 days, 6 jobs a day. One repo is built every day (its
  // workspace is in use during each pass), plus a new one-off repo each day; every job adds a package to the cache
  // and leaves its folder behind (a crash). On day 9 something else fills the disk.
  const d = setup();
  const ws = new Workspaces(d.ws, () => 1);
  const KB = 1024;
  const VOLUME = 6 * 1024 * KB;
  const LOW_MB = 1;
  const du = (p) => {
    let n = 0;
    for (const e of fs.readdirSync(p, { withFileTypes: true })) {
      const q = path.join(p, e.name);
      n += e.isDirectory() ? du(q) : fs.statSync(q).size;
    }
    return n;
  };
  const outside = path.join(d.home, "other-app");
  const freeMB = () => (VOLUME - du(d.home)) / (1024 * KB);
  const workspace = (repo, at) => {
    const dir = path.join(d.ws, repo, "0");
    file(path.join(dir, "bin", "out.dll"), 300 * KB);
    fs.writeFileSync(`${dir}.json`, JSON.stringify({ lastUsed: at }));
  };
  const start = NOW;
  let job = 0;
  let maxCache = 0;
  for (let h = 0; h < 14 * 24; h += 4) {
    const now = start + h * 3600_000;
    const day = Math.floor(h / 24);
    // A job every 4 hours: the daily repo, or (once a day) a one-off repo.
    const repo = h % 24 === 8 ? `oneoff-${day}` : "daily";
    workspace(repo, now);
    const id = `j-${++job}`;
    file(path.join(d.jobs, id, "src", "x"), 10 * KB);
    touchDir(path.join(d.jobs, id), new Date(now));
    const pkg = path.join(d.cache, "nuget", "packages", `pkg${job}`);
    file(path.join(pkg, "1.0.0", "lib.dll"), 200 * KB);
    touchDir(pkg, new Date(now));
    if (day === 9 && !fs.existsSync(outside)) file(path.join(outside, "big"), 3 * 1024 * KB);
    if (h % 6 !== 0 && h % 6 !== 4) continue;
    // Maintenance pass while the daily repo's job is running.
    ws.reserve("daily", "0");
    const pass = { now: () => now, running: () => new Set([id]), diskFreeMB: freeMB, lowDiskMB: LOW_MB };
    await maintain(opts(d, ws, pass));
    assert.deepEqual(fs.readdirSync(d.jobs), [id], `day ${day}: only the running job's folder stays`);
    // The job ended (its folder is kept a while): the caches are cut now that nothing reads them.
    const usage = await maintain(opts(d, ws, { ...pass, running: () => new Set() }));
    ws.unreserve("daily", "0");
    const cacheBytes = du(d.cache);
    maxCache = Math.max(maxCache, cacheBytes);
    const at = `day ${day} hour ${h % 24}`;
    if (freeMB() >= LOW_MB) assert.ok(cacheBytes <= 1024 * KB, `${at}: cache ${cacheBytes} B over the 1 MB cap`);
    assert.ok(usage.cacheMB <= 1, `${at}: reported cache ${usage.cacheMB} MB`);
    for (const w of ws.list()) {
      assert.ok(w.repo === "daily" || now - w.lastUsed < 7 * DAY || freeMB() < LOW_MB, `${at}: ${w.repo}/${w.slot} unused for ${(now - w.lastUsed) / DAY} days`);
    }
    assert.ok(freeMB() >= LOW_MB, `${at}: ${freeMB().toFixed(2)} MB free after the pass, below ${LOW_MB} MB`);
    assert.ok(fs.existsSync(path.join(d.ws, "daily", "0")), `${at}: the workspace in use was removed`);
  }
  // Day 9 on: low disk took the one-off workspaces at once, not after 7 days.
  assert.ok(!ws.list().some((w) => w.repo.startsWith("oneoff-") && Number(w.repo.slice(7)) < 9), ws.list().map((w) => w.repo).join(","));
});
