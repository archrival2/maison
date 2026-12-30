// A job that fills its machine's memory: the worker sees it coming, stops the largest job and not the machine, says why,
// and the coordinator moves the job once, to a larger machine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { cgroupMemory, keepServiceRunning, machineMemory, memoryLimits, MemoryWatch } from "../../packages/worker/dist/memory.js";
import { JobMemory, usesOf } from "../../packages/worker/dist/job-memory.js";
import { endNow, jobObjectMemory, ownGroup, useJobObjects } from "../../packages/worker/dist/own-programs.js";
import { parseWindowsBlock, ProcSampler } from "../../packages/worker/dist/procs.js";
import * as memory from "../../packages/worker/dist/memory.js";
import { jobGroups } from "../../packages/worker/dist/own-programs.js";
import { firstError, plainWait } from "../../packages/coordinator/dist/views.js";
import { formatVerdict } from "../../packages/shared/dist/report.js";
import { servicePlan } from "../../packages/cli/dist/setup-service.js";
import { FakeWorker, makeRepo, rmQuiet, shellJob, startCoordinator, startRealWorker, systemLog, tmpDir, waitFor, waitJobs } from "../helpers.mjs";

/** A program that takes MB of memory and holds it. */
const HOLD = (mb) => `const b = Buffer.alloc(${mb} * 1048576, 1); console.log("holding"); setInterval(() => b[0], 1000);`;

test("the limits: 5% and 1 GB, 10% and 2 GB, less on a small machine", () => {
  assert.deepEqual(memoryLimits(31_437), { lowMB: 1572, tightMB: 3144, jobMB: 1024 });
  assert.deepEqual(memoryLimits(16_384), { lowMB: 1024, tightMB: 2048, jobMB: 1024 });
  assert.deepEqual(memoryLimits(4096), { lowMB: 512, tightMB: 1024, jobMB: 512 });
});

test("the memory that is left, on this system", () => {
  const m = machineMemory();
  assert.ok(m.availableMB > 0 && m.availableMB <= m.totalMB, JSON.stringify(m));
  // Linux in a container or a limited service has less than the machine.
  if (process.platform !== "linux") assert.ok(Math.abs(m.availableMB - process.availableMemory() / 1048576) < 1500, JSON.stringify(m));
});

test("macOS: what programs can still get, also where Node counts only the free pages (its own builds up to 24.15)", () => {
  const vmStat = "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:        64000.\nPages active:      163980.\nPages inactive:    128000.\nPages speculative:  32000.\nPages purgeable:    3200.\nPages wired down: 112422.\n";
  assert.equal(memory.macAvailableMB(vmStat), 3550);
  assert.equal(memory.macAvailableMB(""), undefined);
  if (process.platform === "darwin") assert.ok(Math.abs(memory.availableMB("1.51.0") - memory.availableMB("1.53.0")) < 1500, `${memory.availableMB("1.51.0")} and ${memory.availableMB("1.53.0")}`);
});

test("a container's or a service's own limit is the machine there, and its file cache can be had back", (t) => {
  const root = tmpDir("bm-cg-");
  t.after(() => rmQuiet(root));
  const at = (dir, max, current, cache) => {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
    fs.writeFileSync(path.join(root, dir, "memory.max"), `${max === "max" ? max : max * 1048576}\n`);
    fs.writeFileSync(path.join(root, dir, "memory.current"), `${current * 1048576}\n`);
    fs.writeFileSync(path.join(root, dir, "memory.stat"), `anon 1\nfile 9\ninactive_file ${cache * 524288}\nactive_file ${cache * 524288}\n`);
  };
  at("a", "max", 5000, 0);
  at("a/b", "max", 5000, 0);
  assert.equal(cgroupMemory(root, "0::/a/b\n"), undefined);
  at("a/b", 2048, 1900, 1000);
  assert.deepEqual(cgroupMemory(root, "0::/a/b\n"), { limitMB: 2048, availableMB: 1148 });
  // The slice above it has less left.
  at("a", 4096, 3996, 0);
  assert.deepEqual(cgroupMemory(root, "0::/a/b\n"), { limitMB: 2048, availableMB: 100 });
  // Inside a container, its own cgroup is the root.
  at(".", 1024, 24, 0);
  assert.deepEqual(cgroupMemory(root, "0::/\n"), { limitMB: 1024, availableMB: 1000 });
  assert.equal(cgroupMemory(root, "12:memory:/x\n"), undefined, "the older kind isn't read");
});

test("whose memory it is: by the job in its environment, its group, its parent; build servers count for nobody", () => {
  const list = [
    { pid: 10, ppid: 1, pgid: 10, name: "sh", memMB: 2 },
    { pid: 11, ppid: 10, pgid: 10, name: "dotnet", memMB: 300 },
    { pid: 12, ppid: 11, pgid: 10, name: "dotnet", memMB: 500 },
    // Started by a build server that an earlier job left: its environment says for whom.
    { pid: 13, ppid: 90, pgid: 90, name: "testhost", memMB: 9000 },
    { pid: 90, ppid: 1, pgid: 90, name: "dotnet", memMB: 700 },
    // Its starter is gone, its group isn't.
    { pid: 14, ppid: 1, pgid: 10, name: "node", memMB: 40 },
    // A group of its own under the job.
    { pid: 15, ppid: 11, pgid: 15, name: "node", memMB: 50 },
    { pid: 20, ppid: 1, pgid: 20, name: "sh", memMB: 1 },
    { pid: 21, ppid: 20, pgid: 20, name: "podman", memMB: 60 },
    { pid: 22, ppid: 20, pgid: 20, name: "node", memMB: 70 },
    { pid: 30, ppid: 1, pgid: 30, name: "browser", memMB: 8000 },
  ];
  const about = new Map([
    [12, { cmd: "dotnet /sdk/MSBuild.dll /nodemode:1 /nodeReuse:true", job: "j-a" }],
    [90, { cmd: "dotnet /sdk/MSBuild.dll /nodemode:1 /nodeReuse:true", job: "j-old" }],
    [13, { cmd: "testhost", job: "j-b" }],
    // Its own arguments name a container tool; it's a program like any other.
    [22, { cmd: "node podman-tests.js", job: "j-b" }],
  ]);
  const uses = usesOf(new Map(list.map((p) => [p.pid, p])), [{ pid: 10, job: "j-a" }, { pid: 20, job: "j-b" }], about);
  assert.deepEqual(Object.fromEntries([...uses].map(([j, u]) => [j, [u.mb, u.pids.sort((a, b) => a - b)]])), { "j-a": [392, [10, 11, 14, 15]], "j-b": [9071, [13, 20, 22]] });
});

test("a number that was a job's says nothing once it is another program's", async () => {
  // Windows, whose programs keep the number of a starter that is long gone: only those seen under the job count.
  const list = [
    { pid: 50, ppid: 1, name: "node", memMB: 100 },
    { pid: 60, ppid: 50, name: "explorer", memMB: 900 },
    { pid: 61, ppid: 60, name: "browser", memMB: 5000 },
  ];
  const uses = usesOf(new Map(list.map((p) => [p.pid, p])), [{ pid: 50, job: "j-a", pids: new Set([50]) }], new Map());
  assert.deepEqual(uses.get("j-a"), { mb: 100, pids: [50] });
  if (process.platform === "win32") return;
  // macOS and Linux: a step that is over, with nothing left in its group.
  const p = spawn(process.execPath, ["-e", ""], { detached: true, stdio: "ignore" });
  ownGroup(p, "j-over");
  assert.ok(jobGroups(new Map()).some((g) => g.job === "j-over"));
  await new Promise((r) => p.once("exit", r));
  assert.ok(!jobGroups(new Map()).some((g) => g.job === "j-over"));
});

test("Windows: ending a job's program leaves what only has its number as its starter", { skip: process.platform !== "win32" }, async (t) => {
  const p = spawn(process.execPath, ["-e", `const c = require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "ignore", windowsHide: true }); console.log(c.pid); setTimeout(() => {}, 60000);`], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
  const child = Number(await new Promise((r) => p.stdout.once("data", r)));
  t.after(() => process.kill(child));
  const gone = new Promise((r) => p.once("exit", r));
  await endNow("j-none", [p.pid]);
  await gone;
  process.kill(child, 0);
});

test("a job that the system hit keeps its own failures beside the reason; one that Maison stopped has none", () => {
  const r = { status: "failed", exitCode: 1, durationMs: 5, summary: { failures: [{ name: "adds" }], errors: ["boom"], steps: [], tail: ["x"] } };
  const hit = memory.outOfMemory(r, "w", { usedMB: 2048, totalMB: 4096 });
  assert.deepEqual([hit.status, hit.summary.failures, hit.summary.errors, hit.summary.tail], ["error", [{ name: "adds" }], ["stopped on w: the machine ran out of memory", "the job was using at least 2 GB of 4 GB", "boom"], ["x"]]);
  const stopped = memory.outOfMemory(r, "w", { usedMB: 2048, leftMB: 100, totalMB: 4096 });
  assert.deepEqual([stopped.summary.failures, stopped.summary.errors.length], [[], 2]);
});

test("the job's page leads with the memory, and names the machines with more", () => {
  const errors = ["stopped on laptop: the machine ran out of memory", "the job was using at least 26.4 GB of 30.7 GB", "machines with more memory: office-pc (64 GB)", "boom"];
  const j = { status: "error", summary: { failures: [{ name: "adds" }], errors, steps: [], outOfMemory: { usedMB: 27_000, totalMB: 31_400 } } };
  assert.deepEqual(firstError(j, () => ["Error: worker process died"]), { text: errors[0], detail: errors.slice(1).join("\n") });
});

test("Windows counters: each program's own memory", () => {
  const s = parseWindowsBlock(["P 5768 900 160 node", "W 5768 314572800", "P 900 4 0 services"], 16);
  assert.equal(s.procs.get(5768).memMB, 300);
  assert.equal(s.procs.get(900).memMB, undefined);
});

test("a real program's memory counts for its job, at the samples and when asked at once, and it can be ended", { timeout: 120_000 }, async (t) => {
  const sampler = new ProcSampler({ intervalSec: 1, windowsCounters: process.platform === "win32" });
  useJobObjects(sampler);
  const mem = new JobMemory(sampler);
  let sampled = new Map();
  sampler.onSample(async (s) => (sampled = await mem.sample(s.procs)));
  sampler.start();
  // (Windows: once its helper answers, or the job object would be missing.)
  await waitFor(() => sampler.latest(), { timeoutMs: 40_000, what: "the first sample" });
  const p = spawn(process.execPath, ["-e", HOLD(300)], { detached: process.platform !== "win32", stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
  const gone = new Promise((r) => p.once("exit", r));
  t.after(() => (sampler.stop(), useJobObjects({ jobObject: async () => undefined })));
  ownGroup(p, "j-1");
  await new Promise((r) => p.stdout.once("data", r));
  const fits = (u) => u?.mb >= 250 && u.mb <= 600;
  await waitFor(() => fits(sampled.get("j-1")), { timeoutMs: 30_000, what: "a sample with it" });
  const now = (await mem.now()).get("j-1");
  assert.ok(fits(now), JSON.stringify(now));
  if (process.platform === "win32") assert.ok((await jobObjectMemory()).get("j-1")?.some((x) => x.pid === p.pid && x.bytes > 250 * 1048576), "Windows itself was asked");
  await endNow("j-1", now.pids);
  await gone;
});

/** A machine of 32 GB whose memory and jobs the test sets. */
function watched(over = {}) {
  const s = { left: 20_000, uses: { "j-a": 5000 }, now: 0, stopped: [], tight: [], log: [], killed: [], kills: 0, ...over };
  const uses = () => new Map(Object.entries(s.uses).filter(([, mb]) => mb !== null).map(([j, mb]) => [j, { mb, pids: [] }]));
  s.w = new MemoryWatch({
    read: () => ({ totalMB: 32_000, availableMB: s.left }),
    running: () => Object.keys(s.uses),
    started: (j) => !s.preparing?.includes(j),
    last: uses,
    uses: async () => uses(),
    stop: (job, use, m) => s.stopped.push([job, use.mb, m.availableMB]),
    kills: () => s.kills,
    killed: (job) => s.killed.push(job),
    tight: (why) => s.tight.push(why),
    log: (l) => s.log.push(l),
    now: () => s.now,
  });
  s.tick = async (left = s.left, n = 1) => {
    s.left = left;
    for (let i = 0; i < n; i++) (s.now += 1000), await s.w.tick();
  };
  return s;
}

test("watching: nearly out of memory twice in a row stops the job that uses the most, and only that one", async () => {
  const s = watched({ uses: { "j-a": 5000, "j-b": 22_000, "j-c": null } });
  await s.tick(1500);
  await s.tick(1700);
  await s.tick(1500);
  assert.deepEqual(s.stopped, [], "once is not enough");
  await s.tick(1400);
  assert.deepEqual(s.stopped, [["j-b", 22_000, 1400]]);
  // While it is ending, no other one is; after 10 s without an end, the next.
  await s.tick(1400, 9);
  assert.equal(s.stopped.length, 1);
  delete s.uses["j-b"];
  await s.tick(20_000);
  await s.tick(1400, 2);
  assert.deepEqual(s.stopped.at(-1), ["j-a", 5000, 1400]);
});

test("watching: other programs that fill the memory cost no job, and one line a minute", async () => {
  const s = watched({ uses: { "j-a": 900 } });
  await s.tick(1000, 30);
  assert.deepEqual(s.stopped, []);
  assert.deepEqual(s.log, ["almost out of memory (1 GB of 31.3 GB left), but no job here uses 1 GB or more: other programs do"]);
  await s.tick(1000, 60);
  assert.equal(s.log.length, 2);
});

test("watching: no new jobs while memory is tight; with none running, down to the lower limit", async () => {
  const s = watched();
  await s.tick(3100);
  await s.tick(3500);
  assert.deepEqual(s.tight, ["almost out of memory (3 GB of 31.3 GB left)"], "back only with a quarter more");
  await s.tick(4100);
  assert.equal(s.tight.at(-1), undefined);
  s.uses = {};
  await s.tick(3100);
  assert.equal(s.tight.length, 2);
  await s.tick(1500);
  assert.equal(s.tight.length, 3);
});

test("watching: a program that the system ended is the job's that used the most, or the one too new to have a figure", async () => {
  const s = watched({ uses: { "j-a": 5000, "j-b": 9000 }, kills: 7 });
  await s.tick();
  assert.deepEqual(s.killed, [], "those from before don't count");
  s.kills = 8;
  await s.tick();
  s.uses["j-c"] = null;
  s.kills = 10;
  // (A job that ends asks at once, before its result goes out.)
  s.w.checkKills();
  assert.deepEqual(s.killed, ["j-b", "j-c"]);
});

test("the service keeps running when the system ends a job: the installed unit gets the line that setup writes", { skip: process.platform !== "linux" }, async (t) => {
  const dir = tmpDir("bm-unit-");
  t.after(() => rmQuiet(dir));
  const unit = path.join(dir, "maison-worker.service");
  const old = "[Unit]\nDescription=x\n\n[Service]\nType=simple\nKillMode=mixed\n";
  const calls = [];
  const run = (show) => async (...args) => (calls.push(args.join(" ")), args.includes("show") ? show : "");
  const show = (pid, policy) => `MainPID=${pid}\nOOMPolicy=${policy}\nFragmentPath=${unit}\n`;
  const lines = [];
  const go = async (text, answer) => {
    fs.writeFileSync(unit, text);
    calls.length = 0;
    await keepServiceRunning((l) => lines.push(l), run(answer));
    return fs.readFileSync(unit, "utf8");
  };
  const now = old.replace("Type=simple\n", "Type=simple\nOOMPolicy=continue\n");
  assert.equal(await go(old, show(process.pid, "stop")), now);
  assert.deepEqual(calls.slice(1), ["--user daemon-reload"]);
  assert.equal(lines.length, 1);
  // Another process's service (a worker started by hand or by a test), the line there, or the owner's own choice.
  for (const [text, answer] of [[old, show(1, "stop")], [now, show(process.pid, "continue")], [old, show(process.pid, "kill")], [old, ""]]) {
    assert.equal(await go(text, answer), text);
    assert.equal(calls.length, 1);
  }
});

/** A worker on a machine that seems to have `totalMB`, with room until the test says otherwise. */
async function pretend(co, workerId, totalMB, o = {}) {
  const file = path.join(tmpDir("bm-mem-"), "memory.json");
  const left = (availableMB) => (fs.writeFileSync(`${file}.new`, JSON.stringify({ totalMB, availableMB })), fs.renameSync(`${file}.new`, file));
  left(totalMB);
  // (On Windows the samples come from the performance counters, which a stand-in nvidia-smi turns off.)
  const w = startRealWorker(co.url, { workerId, maxJobs: 2, ...o, env: { MAISON_TEST_MEMORY: file, MAISON_SAMPLE_SEC: "1", MAISON_HEARTBEAT_MS: "500", ...(process.platform === "win32" ? { MAISON_NVIDIA_SMI: undefined } : {}), ...o.env } });
  await waitFor(() => co.c.workers.get(workerId)?.status === "online", { timeoutMs: 40_000, what: `${workerId} online` });
  return { ...w, left };
}
// (brief.js outlasts a sample: on a busy Windows machine, listing the programs takes up to 13 s.)
const FILES = { "hold.js": HOLD(400), "small.js": `const b = Buffer.alloc(60 * 1048576, 1); console.log("small"); setTimeout(() => console.log("small done", b[0]), 9000);`, "brief.js": `const b = Buffer.alloc(300 * 1048576, 1); setTimeout(() => console.log("done", b[0]), ${process.platform === "win32" ? 30_000 : 5000});` };

test("a real worker stops the job that fills the memory, says why, and the job beside it goes on", { timeout: 180_000 }, async (t) => {
  const co = await startCoordinator();
  const repo = makeRepo(FILES);
  const w = await pretend(co, "laptop", 1600);
  t.after(async () => (await w.stop(), await co.close(), rmQuiet(repo.dir)));
  const submit = (command, over) => co.c.submitJob(shellJob({ kind: "git", url: repo.dir, ref: "main" }, command, over)).id;
  const said = (id, text) => waitFor(() => co.c.getLogs(id, 0, 1000).lines.some((l) => l.includes(text)), { timeoutMs: 40_000, what: `${text} in the log` });
  const big = submit("node hold.js", { type: "node", action: "test" });
  const small = submit("node small.js");
  await said(big, "holding");
  await said(small, "small");
  w.left(60);
  const [j] = await waitJobs(co.c, [big], 30_000);
  assert.equal(j.status, "error", JSON.stringify(j.summary));
  assert.equal(j.summary.errors[0], "stopped on laptop: the machine was almost out of memory");
  assert.match(j.summary.errors[1], /^the job was using 0\.[34567] GB, and 0\.1 GB of 1\.6 GB was left$/);
  assert.deepEqual([j.summary.failures, j.summary.note, j.summary.outOfMemory.totalMB], [[], undefined, 1600]);
  assert.ok(j.summary.outOfMemory.usedMB >= 380, JSON.stringify(j.summary.outOfMemory));
  // Tight: nothing new until there is room again.
  const next = submit("node brief.js");
  await waitFor(() => /memory/.test(co.c.workers.get("laptop").busy?.memory ?? ""), { what: "the machine says it is tight" });
  w.left(1500);
  const [s, n] = await waitJobs(co.c, [small, next], 90_000);
  assert.equal(s.status, "passed", JSON.stringify(s.summary));
  assert.equal(n.status, "passed", JSON.stringify(n.summary));
  assert.ok(n.summary.peak.jobMB >= 280 && n.summary.peak.jobMB < 700, JSON.stringify(n.summary.peak));
  assert.equal(co.c.workers.get("laptop").busy, undefined);
});

test("Linux: a job's programs are the first that the system ends, before Maison and the owner's own", { skip: process.platform !== "linux", timeout: 90_000 }, async (t) => {
  const co = await startCoordinator();
  const repo = makeRepo();
  const w = startRealWorker(co.url, { workerId: "w1" });
  t.after(async () => (await w.stop(), await co.close(), rmQuiet(repo.dir)));
  await waitFor(() => co.c.workers.get("w1")?.status === "online", { timeoutMs: 30_000 });
  const id = co.c.submitJob(shellJob({ kind: "git", url: repo.dir, ref: "main" }, "cat /proc/self/oom_score_adj; echo \"it's $0\"")).id;
  await waitJobs(co.c, [id], 30_000);
  assert.ok(co.c.getLogs(id, 0, 1000).lines.some((l) => /^(\[\w+\] )?1000$/.test(l)) && co.c.getLogs(id, 0, 1000).lines.some((l) => /it's \/bin\/sh$/.test(l)), co.c.getLogs(id, 0, 1000).lines.join("\n"));
});

test("what the system ended isn't blamed on a job that has started no program yet", async () => {
  const s = watched({ uses: { "j-big": 26_000, "j-new": null }, preparing: ["j-new"] });
  await s.tick(20_000);
  s.kills = 1;
  await s.tick();
  assert.deepEqual(s.killed, ["j-big"]);
});

/** A pool of stand-ins, each with its memory in GB; a job that runs on one of them runs out of memory there. */
async function pool(sizes, o = {}) {
  const co = await startCoordinator(o.co);
  const ran = [];
  const stopped = (j, w) => {
    ran.push(w.workerId);
    const totalMB = sizes[w.workerId] * 1024;
    w.send({ type: "job_started", jobId: j.jobId });
    if (o.first && ran.length === 1) o.first(co, j);
    if (o.passes === w.workerId) return w.done(j.jobId);
    w.send({ type: "job_done", jobId: j.jobId, status: "error", exitCode: null, durationMs: 10, summary: { failures: [], errors: [`stopped on ${w.workerId}: the machine was almost out of memory`, "the job was using 12 GB"], steps: [], outOfMemory: { usedMB: 12_288, totalMB } } });
  };
  const workers = {};
  // (The first one is alone when the job comes, so that it runs there.)
  const add = async (id) => (await (workers[id] = new FakeWorker(co.url, id, { features: ["shards", "shardVars"], info: { memTotalMB: sizes[id] * 1024 }, onJob: stopped })).connect(), workers[id].heartbeat());
  const names = Object.keys(sizes);
  const submit = (over) => co.c.submitJob(shellJob({ kind: "git", url: "file:///nowhere", ref: "main", sha: "a".repeat(40) }, "big", over)).id;
  return { co, ran, workers, names, add, submit };
}
const all = async (p) => {
  for (const n of p.names) await p.add(n);
};

test("a job that was stopped for memory moves once, to a larger machine, and its log says so", async (t) => {
  const p = await pool({ small: 16, same: 17, large: 61 }, { passes: "large" });
  t.after(() => p.co.close());
  await all(p);
  p.co.c.workers.get("large").info.placement = "paused";
  p.co.c.workers.get("same").info.placement = "paused";
  const id = p.submit();
  await waitFor(() => p.ran.length === 1 && p.co.c.getJob(id).status === "queued", { what: "stopped on the small one" });
  p.co.c.workers.get("same").info.placement = "normal";
  p.co.c.schedule();
  assert.equal(p.co.c.getJob(id).status, "queued", "one of the same size won't do");
  p.co.c.workers.get("large").info.placement = "normal";
  p.co.c.schedule();
  const [j] = await waitJobs(p.co.c, [id], 5000);
  assert.deepEqual([j.status, j.workerId, p.ran], ["passed", "large", ["small", "large"]]);
  assert.ok(systemLog(p.co.c, id).some((l) => l.includes("stopped on small: almost out of memory (job: 12.0 GB); moving it to large")), systemLog(p.co.c, id).join("\n"));
});

test("a coordinator that restarted still knows which machines are too small for a moved job", async (t) => {
  const p = await pool({ small: 16, large: 61 });
  await all(p);
  p.co.c.workers.get("large").info.placement = "paused";
  const id = p.submit();
  await waitFor(() => p.ran.length === 1 && p.co.c.getJob(id).status === "queued", { what: "stopped on the small one" });
  await p.co.close({ keep: true });
  const again = await pool({ small: 16, large: 61 }, { co: { home: p.co.home }, passes: "large" });
  t.after(() => again.co.close());
  await again.add("small");
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual([again.co.c.getJob(id).status, again.ran], ["queued", []]);
  await again.add("large");
  assert.deepEqual([(await waitJobs(again.co.c, [id], 5000))[0].status, again.ran], ["passed", ["large"]]);
});

test("stopped again, sent by name, or with nothing larger: an error that names the machines with more memory", async (t) => {
  const p = await pool({ small: 16, medium: 32, large: 61 });
  t.after(() => p.co.close());
  await p.add("small");
  await p.add("medium");
  const twice = p.submit({ requirements: {} });
  // (Its first machine is the small one: the other is paused until then.)
  let [j] = await waitJobs(p.co.c, [twice], 5000);
  assert.equal(j.status, "error");
  assert.ok(p.ran.length <= 2, String(p.ran));
  assert.equal(j.summary.errors.at(-1), "no machine that can run it has more memory");
  await p.add("large");
  p.ran.length = 0;
  [j] = await waitJobs(p.co.c, [p.submit({ requirements: { workerId: "small" } })], 5000);
  assert.deepEqual([j.status, p.ran, j.attempts], ["error", ["small"], 1]);
  assert.deepEqual(j.summary.errors, ["stopped on small: the machine was almost out of memory", "the job was using 12 GB", "machines with more memory: medium (32 GB), large (61 GB)"]);
  // Not a third machine, though one is larger still.
  p.ran.length = 0;
  p.co.c.workers.get("medium").info.placement = "paused";
  p.co.c.workers.get("large").info.placement = "paused";
  const id = p.submit();
  await waitFor(() => p.ran.length === 1 && p.co.c.getJob(id).status === "queued");
  p.co.c.workers.get("medium").info.placement = "normal";
  p.co.c.schedule();
  [j] = await waitJobs(p.co.c, [id], 5000);
  assert.deepEqual([p.ran, j.status, j.summary.errors.at(-1)], [["small", "medium"], "error", "machines with more memory: large (61 GB)"]);
});

test("a piece of a split job moves the same way, and the rest of its group goes on", async (t) => {
  const p = await pool({ small: 16, large: 61 }, { passes: "large" });
  t.after(() => p.co.close());
  await all(p);
  p.co.c.workers.get("large").info.placement = "paused";
  const id = p.submit({ groupId: "g-00000000d1", shard: { index: 0, count: 1, start: 0, end: 0 } });
  await waitFor(() => p.ran.length === 1 && p.co.c.getJob(id).status === "queued", { what: "stopped on the small one" });
  p.co.c.workers.get("large").info.placement = "normal";
  p.co.c.schedule();
  assert.deepEqual([(await waitJobs(p.co.c, [id], 5000))[0].status, p.ran], ["passed", ["small", "large"]]);
});

test("a job that was cancelled while it was being stopped is cancelled, not moved", async (t) => {
  const p = await pool({ small: 16, large: 61 }, { first: (co, j) => co.c.cancelJob(j.jobId) });
  t.after(() => p.co.close());
  await all(p);
  const [j] = await waitJobs(p.co.c, [p.submit()], 5000);
  assert.deepEqual([p.ran.length, j.status], [1, "cancelled"]);
  assert.ok(!systemLog(p.co.c, j.id).some((l) => l.includes("moving it to")), systemLog(p.co.c, j.id).join("\n"));
});

test("a machine that is nearly out of memory gets no new job of any kind, and the job says what it waits for", async (t) => {
  const p = await pool({ only: 16 }, { passes: "only" });
  t.after(() => p.co.close());
  await all(p);
  const why = "almost out of memory (1.5 GB of 16 GB left)";
  p.workers.only.heartbeat({ busy: { memory: why } });
  await waitFor(() => p.co.c.workers.get("only").busy?.memory);
  const id = p.submit({ requirements: { workerId: "only" } });
  await new Promise((r) => setTimeout(r, 200));
  const job = p.co.c.getJob(id);
  assert.equal(job.status, "queued");
  assert.equal(p.co.c.explainQueued(job), `waiting: only ${why}`);
  assert.equal(plainWait(p.co.c, job), "only is almost out of memory. The job starts when there is room again.");
  p.workers.only.heartbeat();
  assert.equal((await waitJobs(p.co.c, [id], 5000))[0].status, "passed");
});

test("setup writes the worker's service so that it outlives a job that the system ends; the coordinator's has no jobs", () => {
  const plan = (role) => servicePlan({ role, platform: "linux", env: {}, node: "/usr/bin/node", entry: "/opt/maison/lib/worker.mjs", data: "/home/u/.local/share/maison", home: "/home/u", user: "u", exists: () => false }).files[0].content;
  assert.match(plan("worker"), /^Type=simple\nOOMPolicy=continue$/m);
  assert.doesNotMatch(plan("coordinator"), /OOMPolicy/);
});

test("a finished job shows the most memory it held", () => {
  const v = { jobId: "j-1", status: "passed", repo: "r", task: "node/test", worker: "w" };
  assert.match(formatVerdict({ ...v, peak: { ramMB: 1, jobMB: 36_045 } }), /^memory: 35\.2 GB at most$/m);
  assert.match(formatVerdict({ ...v, peak: { jobMB: 60 } }), /^memory: 60 MB at most$/m);
  assert.doesNotMatch(formatVerdict({ ...v, peak: { ramMB: 900 } }), /memory/);
});
