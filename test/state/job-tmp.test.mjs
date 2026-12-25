// A job's temp folder (packages/worker/src/job-tmp.ts): TMPDIR, TEMP and TMP point into the work folder the user chose,
// at <work>/t/<job id>, short enough for a Unix socket below it, and removed with the job.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { makeRepo, ROOT, rmQuiet, shellJob, startCoordinator, startRealWorker, systemLog, tmpDir, waitFor, waitJobs } from "../helpers.mjs";
import { jobTmpDir, makeJobTmp, removeJobTmp, socketPathMax, SOCKET_ROOM, sweepJobTmp } from "../../packages/worker/dist/job-tmp.js";

test("job temp folders: <root>/<id>, while a socket still fits below; else a short folder and a note that says why", () => {
  assert.equal(socketPathMax("darwin"), 103);
  assert.equal(socketPathMax("linux"), 107);
  assert.equal(socketPathMax("win32"), 107);
  const short = jobTmpDir("/w/t", "j-0123456789", { platform: "linux" });
  assert.deepEqual(short, { dir: path.join("/w/t", "0123456789") });
  // The longest root that fits on a Mac, and one character more.
  const fits = 103 - 1 - SOCKET_ROOM - "/0123456789".length;
  const root = (n) => "/" + "d".repeat(n - 1);
  assert.equal(jobTmpDir(root(fits), "j-0123456789", { platform: "darwin" }).note, undefined);
  const deep = jobTmpDir(root(fits + 1), "j-0123456789", { platform: "darwin" });
  assert.equal(deep.dir, path.join("/tmp", "maison-0123456789"), "os.tmpdir() is too long on a Mac itself");
  assert.match(deep.note, /the work folder is too deep for this job's temp folder: .* is \d+ characters.* must be at most \d+\. Temp files go in .*maison-0123456789 instead\. Move the work folder to a shorter path with maison setup folders/);
  // Linux has 4 more bytes.
  assert.equal(jobTmpDir(root(fits + 4), "j-0123456789", { platform: "linux" }).note, undefined);
  assert.equal(jobTmpDir(root(fits + 5), "j-0123456789", { platform: "win32", fallback: "C:\\T" }).dir, path.join("C:\\T", "maison-0123456789"));
});

/** Windows' own temp folder of the user: in a job of the pool, os.tmpdir() is the job's, and too deep for one below it. */
const SYSTEM_TMP = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Temp") : os.tmpdir();

test("a job's TMPDIR, TEMP and TMP are in the work folder on another disk; a socket works there; the folder goes with the job", { timeout: 120_000 }, async (t) => {
  // The data folder in the checkout and the work folder in a short system temp: on a machine whose checkout is on a
  // second disk (the Mac's external one), they're on different disks.
  const home = fs.mkdtempSync(path.join(ROOT, ".test-home-"));
  const work = fs.realpathSync(fs.mkdtempSync(path.join(process.platform === "win32" ? SYSTEM_TMP : "/tmp", "mw-")));
  fs.mkdirSync(path.join(home, "config"), { recursive: true });
  fs.writeFileSync(path.join(home, "config", "folders.json"), JSON.stringify({ work }));
  const other = fs.statSync(home).dev !== fs.statSync(work).dev;
  t.diagnostic(`data ${home}, work ${work}: ${other ? "different disks" : "the same disk on this machine"}`);
  // Left from a worker that stopped mid-job: removed at start.
  fs.mkdirSync(path.join(work, "t", "stale"), { recursive: true });
  const co = await startCoordinator();
  const w = startRealWorker(co.url, { workerId: "tmp-w", home, env: { MAISON_HOME: home } });
  try {
    await waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === 1, { timeoutMs: 30_000, what: "worker" });
    assert.equal(fs.existsSync(path.join(work, "t", "stale")), false, "the leftover temp folder is removed at start");
    const repo = makeRepo();
    const script = [
      "const os=require('os'),net=require('net'),path=require('path'),fs=require('fs');",
      "console.log('TMP:'+os.tmpdir());",
      "console.log('VARS:'+[process.env.TMPDIR,process.env.TEMP,process.env.TMP].join('|'));",
      "fs.writeFileSync(path.join(os.tmpdir(),'left.txt'),'x');",
      // A Unix socket below TMPDIR, the way test runners and agents make them (Windows' paths are pipes instead).
      "if(process.platform==='win32')process.exit(0);",
      "const s=net.createServer().listen(path.join(os.tmpdir(),'x'.repeat(30)+'.sock'),()=>{console.log('SOCKET:ok');s.close()});",
    ].join("");
    fs.writeFileSync(path.join(home, "print.cjs"), script);
    const id = co.c.submitJob(shellJob({ kind: "git", url: repo.dir, ref: "main" }, `node ${JSON.stringify(path.join(home, "print.cjs"))}`)).id;
    const [j] = await waitJobs(co.c, [id], 60_000);
    const lines = co.c.getLogs(id, 0, 1000).lines;
    assert.equal(j.status, "passed", lines.join("\n"));
    const want = path.join(work, "t", id.replace(/^j-/, ""));
    assert.ok(want.length + 1 + SOCKET_ROOM <= socketPathMax(), `${want} fits`);
    assert.ok(lines.some((l) => l.includes(`TMP:${want}`)), lines.join("\n"));
    assert.ok(lines.some((l) => l.includes(`VARS:${want}|${want}|${want}`)), lines.join("\n"));
    if (process.platform !== "win32") assert.ok(lines.some((l) => l.includes("SOCKET:ok")), lines.join("\n"));
    assert.equal(systemLog(co.c, id).some((l) => /too deep/.test(l)), false);
    // Removed with the job's folder, the file the job left in it included.
    await waitFor(() => !fs.existsSync(want), { timeoutMs: 15_000, what: "the temp folder removed after the job" });
  } finally {
    await w.stop();
    await co.close();
    rmQuiet(home);
    rmQuiet(work);
  }
});

test("a work folder too deep for a socket: the job runs, its temp folder is a short one elsewhere, and its log says why", { timeout: 120_000 }, async () => {
  const home = fs.mkdtempSync(path.join(ROOT, ".test-home-"));
  const work = path.join(home, "w".repeat(70));
  fs.mkdirSync(path.join(home, "config"), { recursive: true });
  fs.writeFileSync(path.join(home, "config", "folders.json"), JSON.stringify({ work }));
  const co = await startCoordinator();
  const w = startRealWorker(co.url, { workerId: "tmp-deep", home, env: { MAISON_HOME: home } });
  try {
    await waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === 1, { timeoutMs: 30_000, what: "worker" });
    const id = co.c.submitJob(shellJob({ kind: "git", url: makeRepo().dir, ref: "main" }, `node -e "console.log('TMP:'+require('os').tmpdir())"`)).id;
    const [j] = await waitJobs(co.c, [id], 60_000);
    const lines = co.c.getLogs(id, 0, 1000).lines;
    assert.equal(j.status, "passed", lines.join("\n"));
    const fallback = jobTmpDir(path.join(work, "t"), id).dir;
    assert.ok(!fallback.startsWith(work), fallback);
    assert.ok(lines.some((l) => l.includes(`TMP:${fallback}`)), lines.join("\n"));
    assert.ok(systemLog(co.c, id).some((l) => /the work folder is too deep for this job's temp folder/.test(l)), systemLog(co.c, id).join("\n"));
    await waitFor(() => !fs.existsSync(fallback), { timeoutMs: 15_000, what: "the fallback temp folder removed" });
  } finally {
    await w.stop();
    await co.close();
    rmQuiet(home);
  }
});

test("a read-only folder left in a job's temp folder stops neither the job that comes again nor the clearing at the start", { skip: process.platform === "win32" && "folders have no such permission there" }, async () => {
  const root = tmpDir("bm-jt-");
  const leave = (id) => {
    fs.mkdirSync(path.join(root, id, "ro"), { recursive: true });
    fs.writeFileSync(path.join(root, id, "ro", "x"), "x");
    fs.chmodSync(path.join(root, id, "ro"), 0o555);
  };
  const lines = [];
  try {
    leave("again");
    await makeJobTmp({ dir: path.join(root, "again") });
    assert.deepEqual(fs.readdirSync(path.join(root, "again")), []);
    leave("left");
    leave("kept");
    await sweepJobTmp(root, (l) => lines.push(l), (id) => id === "j-kept");
    assert.deepEqual([fs.readdirSync(root), lines], [["kept"], []]);
  } finally {
    await sweepJobTmp(root, () => {});
    rmQuiet(root);
  }
});

test("a leftover temp folder that can't be deleted yet holds up neither the worker's start nor a job for long", { timeout: 120_000 }, async () => {
  const co = await startCoordinator();
  const home = tmpDir("bm-stuck-");
  // On Windows a folder that is a program's current one can't be deleted; three levels down, Node's own retries took many minutes.
  const deep = path.join(home, "t", "0123456789", "a", "b", "c");
  fs.mkdirSync(deep, { recursive: true });
  const holder = spawn(process.execPath, ["-e", "console.log(1); setInterval(() => {}, 1000)"], { cwd: deep, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  let w;
  try {
    await new Promise((r) => holder.stdout.once("data", r));
    const t0 = Date.now();
    const direct = removeJobTmp({ dir: path.join(home, "t", "0123456789") }).then(() => "deleted", (e) => e.code);
    if (process.platform === "win32") {
      assert.equal(await direct, "EBUSY");
      assert.ok(Date.now() - t0 < 20_000, `gave up after ${Date.now() - t0} ms`);
    } else assert.equal(await direct, "deleted");
    fs.mkdirSync(path.join(home, "t", "9876543210"), { recursive: true });
    w = startRealWorker(co.url, { workerId: "stuck", home });
    await waitFor(() => co.c.workers.get("stuck")?.status === "online", { what: "the worker online", timeoutMs: 40_000 });
    if (process.platform === "win32") assert.ok(fs.existsSync(deep));
    holder.kill();
    await waitFor(() => !fs.readdirSync(path.join(home, "t")).some((n) => n.startsWith("9876543210")), { what: "the other leftover gone", timeoutMs: 20_000 });
  } finally {
    holder.kill();
    await w?.stop();
    rmQuiet(home);
    await co.close();
  }
});
