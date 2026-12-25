// maison move-data: a worker's bulky folders (workspaces, clones, job folders, caches) move to another folder;
// refused when the destination can't hold them; the worker drains first; warm workspaces are still warm after; the
// Machines page shows where its folders are and the free space there.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { cliPush, makeRepo, startCoordinator, startRealWorker, waitFor, waitJobs, tmpDir, rmQuiet, ROOT } from "../helpers.mjs";

function moveData(home, args, env = {}) {
  const p = spawn(process.execPath, [path.join(ROOT, "packages/worker/dist/index.js"), "move-data", ...args], {
    env: { ...process.env, MAISON_HOME: home, MAISON_WORKER_CONFIG: path.join(home, "worker.json"), ...env },
  });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  return new Promise((r) => p.on("close", (code) => r({ code, out })));
}

test("move-data: refused without room; then moved with the worker drained, and its warm workspace is still warm", async (t) => {
  const co = await startCoordinator();
  const home = tmpDir("bm-move-home-");
  const dest = path.join(tmpDir("bm-move-dest-"), "work");
  let w = startRealWorker(co.url, { workerId: "mv", home });
  const repo = makeRepo({ "a.txt": "x\n" });
  t.after(async () => {
    await w.stop();
    await co.close();
    rmQuiet(home);
    rmQuiet(path.dirname(dest));
  });
  await waitFor(() => co.c.workers.get("mv")?.ws, { timeoutMs: 20_000, what: "worker" });
  const { bundleId } = await cliPush(co.url, repo.dir, "--repo", "mv-repo");
  const job = async () => {
    const r = await (await fetch(`${co.url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ bundleId, type: "shell", action: "run", command: "echo built > out.txt" }) })).json();
    await waitJobs(co.c, [r.jobId], 30_000);
    return (await fetch(`${co.url}/api/jobs/${r.jobId}`)).json();
  };
  assert.equal((await job()).status, "passed");
  assert.equal((await job()).workspace, "warm");
  assert.ok(fs.existsSync(path.join(home, "worker", "ws", "mv-repo")));

  // No room: refused before anything happens; the worker keeps working.
  const no = await moveData(home, ["--to", dest, "--no-service"], { MAISON_MOVE_COPY: "1", MAISON_MOVE_FREE_MB: "1" });
  assert.equal(no.code, 1, no.out);
  assert.match(no.out, /not enough space on .*: 1 MB free, .* needed .*nothing moved/);
  assert.ok(fs.existsSync(path.join(home, "worker", "ws", "mv-repo")));
  assert.ok(!fs.existsSync(path.join(home, "worker", "drain")));
  assert.equal(w.p.exitCode, null, "still running");

  // Moved (copied and checked, as across disks); the worker drains and stops.
  const ok = await moveData(home, ["--to", dest, "--no-service"], { MAISON_MOVE_COPY: "1" });
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /worker\/ws: /);
  assert.match(ok.out, /pointed 1 warm workspace\(s\) at the moved clones/);
  await waitFor(() => w.p.exitCode !== null || w.p.signalCode !== null, { timeoutMs: 5000, what: "worker stopped" });
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, "config", "folders.json"), "utf8")).work, dest);
  assert.ok(!fs.existsSync(path.join(home, "worker", "ws")), "the old copy is gone");
  assert.ok(fs.existsSync(path.join(home, "worker.json")) && fs.existsSync(path.join(home, "worker", "pid")), "config and small files stay");
  if (process.platform !== "win32") assert.equal(fs.statSync(dest).mode & 0o077, 0, "owner-only");

  // Started again: same workspace, still warm, in the new place; the Machines page shows the folders.
  await w.stop({ keep: true });
  w = startRealWorker(co.url, { workerId: "mv", home });
  await waitFor(async () => (await (await fetch(`${co.url}/api/settings`)).json()).workers.find((x) => x.workerId === "mv")?.folders?.work === dest, { timeoutMs: 20_000, what: "folders reported" });
  const f = (await (await fetch(`${co.url}/api/settings`)).json()).workers.find((x) => x.workerId === "mv").folders;
  assert.equal(f.data, home);
  assert.ok(f.workFreeMB > 0 && f.dataFreeMB > 0);
  const after = await job();
  assert.equal(after.status, "passed");
  assert.equal(after.workspace, "warm", "warm workspaces stay warm");
  assert.ok(fs.existsSync(path.join(dest, "worker", "ws", "mv-repo", "0", "out.txt")));
});

test("move-data refuses a folder that holds anything else, as setup does: the folder becomes Maison's own", async () => {
  const home = tmpDir("bm-move-home-");
  const disk = tmpDir("bm-move-disk-");
  try {
    fs.mkdirSync(path.join(home, "worker", "ws", "a"), { recursive: true });
    fs.writeFileSync(path.join(home, "worker", "ws", "a", "f"), "x");
    fs.writeFileSync(path.join(home, "worker.json"), JSON.stringify({ workerId: "w" }));
    fs.writeFileSync(path.join(disk, "photo.jpg"), "photo");
    fs.writeFileSync(path.join(disk, ".maison-diskspeed-123"), "x"); // a try stopped while it measured
    const no = await moveData(home, ["--to", disk, "--no-service"]);
    assert.equal(no.code, 1, no.out);
    assert.match(no.out, /already holds other files; choose a new or empty folder, e\.g\. .*maison-work/);
    assert.deepEqual(fs.readdirSync(disk), ["photo.jpg"]);
    // The empty "worker" an earlier move away leaves is no reason to refuse.
    fs.rmSync(path.join(disk, "photo.jpg"));
    fs.mkdirSync(path.join(disk, "worker"));
    const ok = await moveData(home, ["--to", disk, "--no-service"]);
    assert.equal(ok.code, 0, ok.out);
    assert.ok(fs.existsSync(path.join(disk, "worker", "ws", "a", "f")));
  } finally {
    rmQuiet(home);
    rmQuiet(disk);
  }
});

test("move-data stopped by Ctrl+C, while it waits and while it copies: everything is as it was, and a second run works", { skip: process.platform === "win32" }, async (t) => {
  const co = await startCoordinator();
  const home = tmpDir("bm-move-int-");
  const dest = path.join(tmpDir("bm-move-int-dest-"), "work");
  const w = startRealWorker(co.url, { workerId: "mi", home });
  t.after(async () => {
    await w.stop();
    await co.close();
    spawnSync("chmod", ["-R", "u+w", home]);
    rmQuiet(home);
    rmQuiet(path.dirname(dest));
  });
  await waitFor(() => co.c.workers.get("mi")?.ws, { timeoutMs: 20_000, what: "worker" });
  // A big cache with a read-only folder in it, as Go leaves its modules.
  const cache = path.join(home, "cache", "go", "mod");
  fs.mkdirSync(cache, { recursive: true });
  for (let i = 0; i < 3000; i++) fs.writeFileSync(path.join(cache, `f${i}`), "x".repeat(100));
  fs.chmodSync(cache, 0o555);
  const interrupt = (when, env = {}) => {
    const p = spawn(process.execPath, [path.join(ROOT, "packages/worker/dist/index.js"), "move-data", "--to", dest, "--no-service"], { env: { ...process.env, MAISON_HOME: home, MAISON_WORKER_CONFIG: path.join(home, "worker.json"), ...env } });
    let out = "";
    let sent = false;
    const see = (d) => {
      out += d;
      if (!sent && when.test(out)) (sent = true), p.kill("SIGINT");
    };
    p.stdout.on("data", see);
    p.stderr.on("data", see);
    return new Promise((r) => p.on("close", (code) => r({ code, out })));
  };
  // While it waits for a job: the worker goes on, and takes jobs.
  const long = co.c.submitJob({ repoName: "x", source: { kind: "none" }, type: "shell", action: "run", command: "node -e \"setTimeout(()=>{},4000)\"", requirements: { workerId: "mi" }, timeoutSec: 60 }).id;
  await waitFor(() => co.c.workers.get("mi").running.has(long), { what: "the job" });
  const a = await interrupt(/waiting for the worker/);
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /stopping: everything is put back first[\s\S]*stopped by SIGINT/);
  assert.ok(!fs.existsSync(path.join(home, "worker", "drain")));
  assert.equal(w.p.exitCode, null);
  await waitJobs(co.c, [long], 20_000);
  // While it copies: the copy goes, the original stays, and the next run isn't refused.
  const b = await interrupt(/stopping the worker/, { MAISON_MOVE_COPY: "1" });
  assert.equal(b.code, 1, b.out);
  assert.match(b.out, /everything put back: stopped by SIGINT/);
  assert.equal(fs.readdirSync(cache).length, 3000);
  assert.ok(!fs.existsSync(path.join(home, "config", "folders.json")));
  const c = await moveData(home, ["--to", dest, "--no-service"], { MAISON_MOVE_COPY: "1" });
  assert.equal(c.code, 0, c.out);
  assert.equal(fs.readdirSync(path.join(dest, "cache", "go", "mod")).length, 3000);
  assert.ok(!fs.existsSync(path.join(home, "cache")), "the old one is deleted, read-only folder and all");
  spawnSync("chmod", ["-R", "u+w", dest]);
});

test("a folder is deleted whole though Ctrl+C is pressed again and again", { skip: process.platform === "win32" }, async () => {
  const dir = tmpDir("bm-move-rm-");
  const tree = path.join(dir, "tree");
  fs.mkdirSync(tree);
  for (let i = 0; i < 20_000; i++) fs.writeFileSync(path.join(tree, `f${i}`), "");
  const code = `process.on("SIGINT", () => {}); const { removeTree } = await import(process.argv[1]); console.log("go"); await removeTree(process.argv[2]);`;
  const p = spawn(process.execPath, ["--input-type=module", "-e", code, pathToFileURL(path.join(ROOT, "packages/worker/dist/git.js")).href, tree], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let err = "";
  p.stderr.on("data", (d) => (err += d));
  let timer;
  // As a terminal does: to every program of the group. (Once it has begun to delete.)
  const begun = () => {
    try {
      return fs.readdirSync(tree).length < 20_000;
    } catch {
      return false; // deleted
    }
  };
  p.stdout.once("data", () => (timer = setInterval(() => p.exitCode === null && begun() && process.kill(-p.pid, "SIGINT"), 2)));
  const exit = await new Promise((r) => p.once("exit", r));
  clearInterval(timer);
  assert.equal(exit, 0, err);
  assert.ok(!fs.existsSync(tree));
  rmQuiet(dir);
});
