// A worker that stops, or is killed, leaves nothing of its jobs running, and sends the files of a finished job first. An
// update waits for those files, and its test job doesn't wait for the other workers of the same machine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { endJob, endLeftGroups, fromJob, notShared, ownGroup, useJobObjects } from "../../packages/worker/dist/own-programs.js";
import { ProcSampler } from "../../packages/worker/dist/procs.js";
import { FakeWorker, makeRepo, rmQuiet, shellJob, sleep, startCoordinator, startRealWorker, tmpDir, waitFor, waitJobs } from "../helpers.mjs";

const alive = (pid) => {
  try {
    return process.kill(pid, 0) && (process.platform === "win32" || !/^Z/.test(spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim()));
  } catch {
    return false;
  }
};
// Doesn't end when asked to, as a server or a simulator that is busy.
const STUBBORN = `process.on("SIGTERM", () => {}); require("fs").writeFileSync(process.argv[2], String(process.pid)); setInterval(() => {}, 1000);`;

for (const how of ["SIGTERM", "SIGKILL"])
  test(`a job's programs end with their worker: ${how === "SIGKILL" ? "killed, they end at its next start" : "stopped"}`, { skip: process.platform === "win32" }, async () => {
    const co = await startCoordinator();
    const repo = makeRepo({ "s.js": STUBBORN });
    const home = tmpDir("bm-stop-");
    const out = path.join(home, "pid");
    let w = startRealWorker(co.url, { workerId: "w1", home });
    try {
      await waitFor(() => co.c.workers.get("w1")?.status === "online", { timeoutMs: 30_000, what: "the worker" });
      co.c.submitJob(shellJob({ kind: "git", url: repo.dir, ref: "main" }, `node s.js ${out}`, { timeoutSec: 60 }));
      await waitFor(() => fs.existsSync(out) && fs.readFileSync(out, "utf8"), { timeoutMs: 20_000, what: "the job" });
      const pid = Number(fs.readFileSync(out, "utf8"));
      const gone = new Promise((r) => w.p.once("exit", r));
      w.p.kill(how);
      await gone;
      if (how === "SIGKILL") {
        assert.ok(alive(pid), "nobody could end it yet");
        w = startRealWorker(co.url, { workerId: "w1", home });
      }
      await waitFor(() => !alive(pid), { timeoutMs: 20_000, what: "the job's program ended" });
      if (how === "SIGKILL") await waitFor(() => /was still running here from before this start: ended/.test(w.log()), { timeoutMs: 5000, what: "a line about it" });
    } finally {
      await w.stop();
      await co.close();
      rmQuiet(repo.dir);
    }
  });

test("the next start ends only what is surely its own", { skip: process.platform === "win32" }, async () => {
  const dir = tmpDir("bm-left-");
  const file = path.join(dir, "groups.json");
  const start = (env = {}) => spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore", env: { ...process.env, ...env } });
  const [stranger, dated, marked] = [start(), start(), start({ MAISON_JOB_ID: "j-3" })];
  try {
    await sleep(300);
    const hour = Date.now() - 3600_000;
    // A stranger that got the number of an old command; one whose start fits; one that carries the job's id.
    fs.writeFileSync(file, JSON.stringify([{ pid: stranger.pid, at: hour, job: "j-1" }, { pid: dated.pid, at: Date.now() - 300, job: "j-2" }, { pid: marked.pid, at: hour, job: "j-3" }, { pid: 1, at: hour, job: "j-4" }, { pid: "x" }]));
    const said = [];
    endLeftGroups(file, (l) => said.push(l));
    await waitFor(() => !alive(dated.pid) && !alive(marked.pid), { timeoutMs: 5000, what: "its own two ended" });
    assert.ok(alive(stranger.pid));
    assert.equal(said.length, 2);
    fs.writeFileSync(file, "{ cut o");
    endLeftGroups(file, () => assert.fail("nothing to end"));
  } finally {
    for (const p of [stranger, dated, marked]) p.kill("SIGKILL");
    rmQuiet(dir);
  }
});

/** A program that does nothing, started by `node -e` as a script would: detached, or in the step's own process group. */
const leave = (file, o = {}) => `const p = require("child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", ...${JSON.stringify(o.args ?? [])}], { detached: ${!!o.detached}, stdio: "ignore", windowsHide: true, env: { ...process.env, ...${JSON.stringify(o.env ?? {})} } }); require("fs").writeFileSync(${JSON.stringify(file)}, String(p.pid)); p.unref();`;

test("what a job left running ends with it, and its log says so; the next step can still use it; shared build servers and what a script keeps stay", async () => {
  const co = await startCoordinator();
  const dir = tmpDir("bm-left-");
  const at = (n) => path.join(dir, n);
  const pid = (n) => Number(fs.readFileSync(at(n), "utf8"));
  const kept = { env: { MAISON_JOB_ID: "" }, detached: true };
  const repo = makeRepo({
    "server.js": leave(at("server"), { detached: true }),
    "group.js": leave(at("group")),
    "msbuild.js": leave(at("msbuild"), { detached: true, args: ["/nodemode:1", "/nodeReuse:true"] }),
    "kept.js": leave(at("kept"), kept),
    "check.js": `process.kill(Number(require("fs").readFileSync(${JSON.stringify(at("server"))}, "utf8")), 0);`,
  });
  const w = startRealWorker(co.url, { workerId: "w1" });
  try {
    await waitFor(() => co.c.workers.get("w1")?.status === "online", { timeoutMs: 30_000, what: "the worker" });
    const id = co.c.submitJob({ ...shellJob({ kind: "git", url: repo.dir, ref: "main" }, "node server.js && node group.js && node msbuild.js && node kept.js && node check.js"), timeoutSec: 60 }).id;
    const [j] = await waitJobs(co.c, [id], 40_000);
    const log = co.c.getLogs(id, 0, 1000).lines.join("\n");
    assert.equal(j.status, "passed", log + w.log());
    assert.ok(alive(pid("msbuild")), "a build server serves the next jobs too");
    if (process.platform !== "win32") {
      assert.ok(!alive(pid("server")) && !alive(pid("group")), w.log());
      assert.match(log, /the job left 2 programs running; ended: .*setInterval.*\(process \d+\)/);
      assert.ok(alive(pid("kept")), "started without the job's id");
    }
  } finally {
    for (const f of fs.readdirSync(dir))
      try {
        process.kill(pid(f), "SIGKILL");
      } catch {}
    await w.stop();
    await co.close();
    rmQuiet(repo.dir);
    rmQuiet(dir);
  }
});

test("Windows: a program is ended with its job though its starter was gone at once; one of another job stays", { skip: process.platform !== "win32" }, async () => {
  const sampler = new ProcSampler({ windowsCounters: true, intervalSec: 60 }).start(); // (no sample sees the starters)
  // step -> a program that ends at once -> the one that stays
  const start = (then) => `console.log(require("child_process").spawnSync(process.execPath, ["-e", ${JSON.stringify(then)}], { encoding: "utf8", windowsHide: true }).stdout)`;
  const run = async (job) => {
    const p = spawn(process.execPath, ["-e", start(`console.log(require("child_process").spawn(process.execPath, ["-e", "setInterval(()=>{},1000)", "${job}"], { detached: true, stdio: "ignore" }).pid); process.exit()`)], { windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
    ownGroup(p, job);
    const [out] = await Promise.all([once(p.stdout, "data"), once(p, "close")]);
    return Number(out[0]);
  };
  const pids = [];
  try {
    useJobObjects(sampler);
    await waitFor(async () => (await sampler.jobObject("left", 1)) === "none", { timeoutMs: 30_000, what: "PowerShell to be ready" });
    for (const job of ["j-1", "j-2"]) pids.push(await run(job));
    const said = [];
    await endJob("j-1", (l) => said.push(l));
    assert.match(said.join(), /the job left a program running; ended: .*setInterval.* j-1 \(process \d+\)/);
    assert.ok(!alive(pids[0]) && alive(pids[1]));
  } finally {
    sampler.stop();
    for (const p of pids) if (alive(p)) process.kill(p);
  }
});

test("Windows: an answer about a job object reaches who asked, also when one before it was lost or came in the middle of a sample", { skip: process.platform === "win32" }, async () => {
  const dir = tmpDir("bm-ps-");
  const PATH = process.env.PATH;
  // Stands in for PowerShell: no answer about 1; the one about 2 in the middle of a line.
  fs.writeFileSync(path.join(dir, "powershell.exe"), `#!${process.execPath}
process.stdout.write("\\nJ ready\\nP 4 0 0.0 Sys");
require("readline").createInterface({ input: process.stdin }).on("line", (l) => { if (!l.endsWith(" 1")) process.stdout.write("\\nJ " + l + " ok 10" + l.split(" ")[1] + "\\n"); });
`, { mode: 0o755 });
  process.env.PATH = `${dir}${path.delimiter}${PATH}`;
  const sampler = new ProcSampler({ windowsCounters: true }).start();
  try {
    await waitFor(async () => (await sampler.jobObject("left", 9)) === "ok 109", { what: "it to start" });
    const t0 = Date.now();
    assert.deepEqual(await Promise.all([1, 2, 3].map((p) => sampler.jobObject("left", p))), [undefined, "ok 102", "ok 103"]);
    assert.ok(Date.now() - t0 < 1000);
  } finally {
    process.env.PATH = PATH;
    sampler.stop();
    rmQuiet(dir);
  }
});

test("Windows: a job's programs are told from others' by who started whom, and when", () => {
  const p = (pid, ppid, at, cmd = `p${pid}`) => ({ pid, ppid, at, cmd });
  const known = new Map([[10, { at: 100, last: 500 }], [20, { at: 250, last: 300 }]]); // step 10 ended at 500; program 20 was last seen under it at 300
  const left = (all) => fromJob(all, known).map((x) => x.pid).sort((a, b) => a - b);
  assert.deepEqual(left([p(11, 10, 200), p(12, 11, 700), p(20, 99, 250), p(21, 20, 280)]), [11, 12, 20, 21]);
  // Older than the job, though its starter had the step's number; started under a later owner of that number.
  assert.deepEqual(left([p(13, 10, 50), p(14, 10, 600), p(10, 1, 550), p(15, 10, 560)]), []);
  assert.deepEqual(left([p(20, 99, 400), p(22, 20, 450)]), [], "another program has the number of one seen before");
  // The job's program has the number of the long gone starter of the user's desktop.
  assert.deepEqual(left([p(20, 10, 250), p(30, 20, 5), p(31, 30, 270), p(32, 20, 260)]), [20, 32]);
  // What a build server started may be at another job's work.
  const all = [p(20, 10, 250), p(40, 20, 260, "dotnet MSBuild.dll /nodemode:1"), p(41, 40, 270), p(42, 41, 280), p(43, 20, 290)];
  assert.deepEqual(notShared(fromJob(all, known), all).map((x) => x.pid), [20, 43]);
  const box = [p(1, 0, 1, "/run/podman-init -- maison worker"), p(50, 1, 260, "sleep 77")];
  assert.deepEqual(notShared([box[1]], box).map((x) => x.pid), [50], "in a container of Podman's, a program without a starter is under its first one");
});

test("what a step left running for the next one is known until its job ends", { skip: process.platform === "win32" }, async () => {
  const dir = tmpDir("bm-left-");
  const file = path.join(dir, "groups.json");
  const noted = () => JSON.parse(fs.readFileSync(file, "utf8")).map((g) => g.job);
  endLeftGroups(file, () => {});
  const p = spawn("/bin/sh", ["-c", "trap '' TERM; sleep 30 &"], { detached: true, stdio: "ignore", env: { ...process.env, MAISON_JOB_ID: "j-7" } });
  try {
    ownGroup(p, "j-7");
    await new Promise((r) => p.once("exit", r));
    assert.deepEqual(noted(), ["j-7"]);
    const said = [];
    await endJob("j-7", (l) => said.push(l));
    assert.match(said.join(), /the job left a program running; ended: sleep 30 \(process \d+\)/, "also one that doesn't end when asked to");
    await waitFor(() => !alive(Number(said.join().match(/process (\d+)/)[1])), { timeoutMs: 5000, what: "it ended" });
    assert.deepEqual(noted(), []);
  } finally {
    rmQuiet(dir);
  }
});

test("a worker that is stopped sends the files of a finished job first", { skip: process.platform === "win32" }, async () => {
  const co = await startCoordinator();
  const repo = makeRepo({ "f.txt": "x" });
  const w = startRealWorker(co.url, { workerId: "w1", env: { MAISON_ARTIFACT_DELAY_MS: "3000" } });
  try {
    await waitFor(() => co.c.workers.get("w1")?.status === "online", { timeoutMs: 30_000, what: "the worker" });
    const id = co.c.submitJob({ ...shellJob({ kind: "git", url: repo.dir, ref: "main" }, "echo out > out.txt"), artifacts: ["out.txt"] }).id;
    await waitJobs(co.c, [id], 20_000);
    assert.equal(co.c.filesComing("w1"), true);
    assert.equal(co.c.filesComing("w2"), false);
    await w.stop();
    assert.equal(co.c.getJob(id).artifactRecord?.status, "stored", w.log());
    assert.equal(co.c.filesComing("w1"), false);
  } finally {
    await w.stop();
    await co.close();
    rmQuiet(repo.dir);
  }
});

test("an update's test job runs while the machine's other worker is busy; any other job waits", async () => {
  const co = await startCoordinator();
  const pc = new FakeWorker(co.url, "pc", { maxJobs: 1, onJob: (j, w) => (w.running.add(j.jobId), w.send({ type: "job_started", jobId: j.jobId })) });
  const wsl = new FakeWorker(co.url, "wsl", { maxJobs: 1, runMs: 50, info: { sharesHardwareWith: "pc" } });
  try {
    await pc.connect();
    await wsl.connect();
    const src = { kind: "git", url: "x", ref: "main" };
    const on = (workerId) => co.c.submitJob(shellJob(src, "x", { requirements: { workerId } })).id;
    const busy = on("pc");
    await waitFor(() => pc.running.has(busy), { what: "the PC busy" });
    const other = on("wsl");
    await sleep(300);
    assert.equal(co.c.getJob(other).status, "queued");
    const check = on("wsl");
    co.c.holds.set("wsl", check);
    co.c.schedule();
    const [j] = await waitJobs(co.c, [check], 5000);
    assert.equal(j.status, "passed");
    assert.equal(co.c.getJob(other).status, "queued");
  } finally {
    await pc.close();
    await wsl.close();
    await co.close();
  }
});
