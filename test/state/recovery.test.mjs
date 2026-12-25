// Failure and recovery. Each case ends with no job lost, run twice or stuck, a verdict that says what happened,
// and the pool back to normal with no hand restart:
//   - the coordinator killed (SIGKILL) mid-job and started again;
//   - a worker killed mid-job, killed and started again at once (a reboot), and killed mid-transfer (its upload cut);
//   - the network dropped briefly, and for longer than the offline time;
//   - the coordinator's disk full (its database refusing writes), and a damaged or locked database;
//   - the clock jumping forward and back.
// Times are scaled down so the suite runs in about a minute: a worker is offline after 2 s of silence (35 s in a real
// pool), so the "30 s" drop is 1 s and the "10 min" one 6 s. The cases that need real machines and real times are in
// the RUNBOOK's "Failures on real machines". Processes are real (coordinator, workers, their jobs) and killed with
// SIGKILL, so nothing gets to clean up first; a worker reaches the coordinator through a TCP proxy that can go
// silent or slow down.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { cliPush, ROOT, FakeWorker, makeRepo, rmQuiet, shellJob, sleep, startCoordinator, startRealWorker, systemLog, tmpDir, track, waitFor, waitJobs, freePort } from "../helpers.mjs";
import { dbProblem } from "../../packages/coordinator/dist/sqlite.js";
import { jobView } from "../../packages/coordinator/dist/core.js";
import { formatVerdict } from "../../packages/shared/dist/report.js";
import { jobResult } from "../../packages/shared/dist/mcp-results.js";

const COORD = path.join(ROOT, "packages/coordinator/dist/index.js");
const win = process.platform === "win32";
// A worker that beats often, so "silent for 2 s" means something.
const FAST = { MAISON_HEARTBEAT_MS: "300", MAISON_RESEND_MS: "500" };
const FAST_CORE = { offlineAfterMs: 2000, sweepMs: 200, uploadGraceMs: 1500 };

/**
 * A job script that runs long the first time and quickly after: the first run leaves `mark`, so a job moved to
 * another worker (or run again) finishes at once and says so. `big` makes the first run leave a large artifact.
 */
function jobRepo({ sleepMs = 20_000, bigMB = 0 } = {}) {
  const mark = path.join(tmpDir("bm-mark-"), "first-run");
  const script = `const fs = require("fs");
fs.mkdirSync("out", { recursive: true });
if (fs.existsSync(${JSON.stringify(mark)})) {
  fs.writeFileSync("out/run.txt", "second run\\n");
  console.log("second run");
} else {
  fs.writeFileSync(${JSON.stringify(mark)}, String(process.pid));
  ${bigMB ? `fs.writeFileSync("out/big.bin", require("crypto").randomBytes(${bigMB} * 1048576));` : ""}
  console.log("first run");
  setTimeout(() => {}, ${sleepMs});
}
`;
  return { repo: makeRepo({ "job.js": script }), mark };
}

/**
 * A TCP proxy to 127.0.0.1:target. drop() stops open connections moving (what is sent waits, as TCP holds and resends
 * it through an outage) and refuses new ones; restore() lets it all through. throttle(bytes per second) slows what
 * clients send. A connection one side closes meanwhile is closed on the other side too.
 */
async function proxy(target) {
  let dropped = false;
  let rate = 0;
  const pairs = new Set();
  const server = net.createServer((client) => {
    if (dropped) return client.destroy();
    const up = net.connect(target, "127.0.0.1");
    const pair = { client, up };
    pairs.add(pair);
    const end = () => {
      pairs.delete(pair);
      client.destroy();
      up.destroy();
    };
    client.on("error", end).on("close", end);
    up.on("error", end).on("close", end);
    if (dropped) (client.pause(), up.pause());
    up.on("data", (d) => client.destroyed || client.write(d));
    // Throttled data waits in a queue, not in a paused socket: a paused socket would not see its peer go away.
    const queue = [];
    let pumping = false;
    const pump = async () => {
      if (pumping) return;
      pumping = true;
      while (queue.length && !up.destroyed) {
        if (dropped) {
          await sleep(50);
          continue;
        }
        const step = Math.max(1, rate ? rate / 20 : Infinity);
        const d = queue[0];
        up.write(d.subarray(0, step));
        if (d.length > step) queue[0] = d.subarray(step);
        else queue.shift();
        if (rate) await sleep(50);
      }
      pumping = false;
    };
    client.on("data", (d) => {
      if (up.destroyed) return;
      if (!rate && !queue.length) return void up.write(d);
      queue.push(d);
      void pump();
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    drop: () => {
      dropped = true;
      for (const p of pairs) (p.client.pause(), p.up.pause());
    },
    restore: () => {
      dropped = false;
      for (const p of pairs) (p.client.resume(), p.up.resume());
    },
    throttle: (bps) => (rate = bps),
    /** What the coordinator sends doesn't arrive. */
    mute: () => pairs.forEach((p) => p.up.pause()),
    /** Every connection breaks: what is on its way is lost. */
    cut: () => pairs.forEach((p) => (p.client.destroy(), p.up.destroy())),
    close: () => {
      for (const p of pairs) (p.client.destroy(), p.up.destroy());
      return new Promise((r) => server.close(() => r()));
    },
  };
}

const kill = (rw) =>
  new Promise((r) => {
    if (rw.p.exitCode !== null || rw.p.signalCode !== null) return r();
    rw.p.once("exit", () => r());
    rw.p.kill("SIGKILL");
  });
const onWorker = (c, id, w) => c.getJob(id)?.status === "running" && c.getJob(id)?.workerId === w;
const online = (c, w) => c.workers.get(w)?.status === "online" && !!c.workers.get(w)?.ws;

test("storage errors are named: a full disk, a database locked by another program, a damaged one", () => {
  const dir = tmpDir("bm-sq-");
  try {
    const file = path.join(dir, "t.db");
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE t (x BLOB)");
    // Full: the database may grow no further, as when the disk has no room.
    db.exec(`PRAGMA max_page_count = ${db.prepare("PRAGMA page_count").get().page_count}`);
    let full;
    try {
      for (let i = 0; i < 1000; i++) db.prepare("INSERT INTO t VALUES (randomblob(4096))").run();
    } catch (e) {
      full = e;
    }
    assert.equal(dbProblem(full, file)?.kind, "full", String(full));
    assert.match(dbProblem(full, file).message, /the coordinator's disk is full \(.*t\.db\): free some space on it\. Nothing was lost/);
    assert.equal(dbProblem(full).status, 507);
    assert.equal(dbProblem(Object.assign(new Error("disk I/O error"), { code: "ERR_SQLITE_ERROR", errcode: 4874 })).kind, "full");
    db.exec("PRAGMA max_page_count = 1073741823");
    // Locked: another connection holds the write lock, and this one doesn't wait.
    db.exec("BEGIN EXCLUSIVE");
    const other = new DatabaseSync(file, { timeout: 0 });
    let busy;
    try {
      other.prepare("INSERT INTO t VALUES (1)").run();
    } catch (e) {
      busy = e;
    }
    db.exec("ROLLBACK");
    other.close();
    db.close();
    assert.equal(dbProblem(busy)?.kind, "busy", String(busy));
    assert.equal(dbProblem(busy).status, 503);
    // Damaged: not a database at all.
    fs.writeFileSync(path.join(dir, "bad.db"), Buffer.alloc(8192, 7));
    let bad;
    try {
      new DatabaseSync(path.join(dir, "bad.db")).prepare("SELECT * FROM sqlite_master").all();
    } catch (e) {
      bad = e;
    }
    assert.equal(dbProblem(bad)?.kind, "corrupt", String(bad));
    assert.match(dbProblem(bad).message, /maison coordinator restore/);
    assert.equal(dbProblem(new Error("something else")), undefined);
    assert.equal(dbProblem(Object.assign(new Error("write failed"), { code: "ENOSPC" }))?.kind, "full");
  } finally {
    rmQuiet(dir);
  }
});

test("the clock jumping forward 3 h and back: no worker goes offline, no job times out; a silent worker is still noticed", async () => {
  const real = Date.now;
  let offset = 0;
  Date.now = () => real() + offset;
  const co = await startCoordinator({ core: { ...FAST_CORE, deadlineGraceMs: 0 } });
  const fw = new FakeWorker(co.url, "w-clock", { onJob: (j, f) => (f.running.add(j.jobId), f.send({ type: "job_started", jobId: j.jobId })) });
  let beat;
  try {
    await fw.connect();
    beat = setInterval(() => fw.heartbeat(), 200);
    const id = co.c.submitJob(shellJob({ kind: "git", url: "x", ref: "main" }, "sleep 1000", { timeoutSec: 30 })).id;
    await waitFor(() => onWorker(co.c, id, "w-clock"), { what: "job running" });
    for (const jump of [3 * 3600_000, -3 * 3600_000]) {
      offset += jump;
      await sleep(800);
      assert.ok(online(co.c, "w-clock"), `after a jump of ${jump / 3600_000} h the worker is still online`);
      assert.equal(co.c.getJob(id).status, "running", `after a jump of ${jump / 3600_000} h: ${systemLog(co.c, id).join("\n")}`);
    }
    // Back to silence: still noticed within the offline time, whatever the wall clock says.
    clearInterval(beat);
    await waitFor(() => co.c.workers.get("w-clock")?.status === "offline", { timeoutMs: 5000, what: "silent worker offline" });
    await waitFor(() => co.c.getJob(id).status === "queued", { timeoutMs: 3000, what: "job requeued" });
    assert.ok(systemLog(co.c, id).some((l) => /requeued: worker w-clock went offline/.test(l)));
  } finally {
    clearInterval(beat);
    Date.now = real;
    await fw.close();
    await co.close();
  }
});

/** A coordinator as its own process, on `home`, port `port` (keys off: this test is about recovery, not keys). */
async function coordinatorProcess(home, port) {
  const env = { ...process.env, MAISON_HOME: home, MAISON_LOG_FILE: "" };
  if (!fs.existsSync(path.join(home, "config", "coordinator.json"))) {
    const init = spawn(process.execPath, [COORD, "init", "--port", String(port)], { env, stdio: "ignore" });
    await new Promise((r) => init.on("close", r));
    const file = path.join(home, "config", "coordinator.json");
    const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...cfg, port, mdns: false, host: "127.0.0.1", tls: "off", requireAuth: false, sandbox: { untrustedRepos: "off" }, publicUrl: `http://127.0.0.1:${port}` }, null, 2));
  }
  const p = track(spawn(process.execPath, [COORD, "run"], { env, stdio: ["ignore", "pipe", "pipe"] }));
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  const url = `http://127.0.0.1:${port}`;
  return { p, url, log: () => out, exited: new Promise((r) => p.on("exit", (code) => r(code))) };
}

const getJson = async (url) => (await fetch(url)).json();
/** A job as a client submits it over the API: the repository pushed, then a command on it. */
const apiJob = async (url, dir, command) => JSON.stringify({ bundleId: (await cliPush(url, dir)).bundleId, type: "shell", action: "run", command });

// Down for 1 s, the job (4 s) goes on after the restart; down for 6 s, it ends while the coordinator is away, and its
// result waits on the worker with the output it printed meanwhile (which once arrived after the result, and was lost).
for (const downMs of [1000, 6000])
test(`the coordinator killed (SIGKILL) mid-job and started again ${downMs / 1000} s later: the job finishes once, with all its output, and the worker comes back by itself`, async () => {
  const home = path.join(tmpDir("bm-ck-"), "maison-data");
  const port = await freePort();
  // A job of its checkout only (a coordinator of its own sandboxes jobs, so nothing is written outside it).
  const repo = makeRepo({ "job.js": "setTimeout(() => console.log('done'), 4000);\n" });
  let co = await coordinatorProcess(home, port);
  const rw = startRealWorker(co.url, { workerId: "w-ck", env: FAST });
  try {
    await waitFor(async () => (await getJson(`${co.url}/api/workers/w-ck`).catch(() => ({}))).online === true, { timeoutMs: 30_000, what: "worker online" });
    const r = await fetch(`${co.url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: await apiJob(co.url, repo.dir, "node job.js") });
    const body = await r.json();
    const id = body.jobId;
    assert.ok(id, `submitted: ${r.status} ${JSON.stringify(body)}`);
    // Mid-job: the worker has it and runs it. "running" alone is set when it is sent: a coordinator killed before
    // the worker has it gives it to the worker again (requeued: worker restarted without the job), which is right too.
    await waitFor(async () => (await getJson(`${co.url}/api/jobs/${id}`)).status === "running" && /\[maison\] \$ node job\.js/.test(await (await fetch(`${co.url}/api/jobs/${id}/logs?download=1`)).text()), { timeoutMs: 30_000, what: "job started on the worker" });
    co.p.kill("SIGKILL");
    await co.exited;
    await sleep(downMs);
    co = await coordinatorProcess(home, port);
    await waitFor(async () => ["passed", "failed", "error"].includes((await getJson(`${co.url}/api/jobs/${id}`).catch(() => ({}))).status), { timeoutMs: 40_000, what: "job finished after the restart" });
    const j = await getJson(`${co.url}/api/jobs/${id}`);
    assert.equal(j.status, "passed", JSON.stringify(j) + co.log() + rw.log());
    const logText = await (await fetch(`${co.url}/api/jobs/${id}/logs?download=1`)).text();
    assert.equal(logText.match(/\[maison\] assigned to /g)?.length, 1, "run once, not again after the restart:\n" + logText);
    assert.match(logText, /\(attempt 1\)/);
    assert.equal(logText.match(/^done$/gm)?.length, 1, logText + "\n--- coordinator\n" + co.log() + "\n--- worker\n" + rw.log());
    assert.equal((await getJson(`${co.url}/api/workers/w-ck`)).online, true, "the worker reconnected by itself");
  } finally {
    await rw.stop();
    co.p.kill("SIGKILL");
    rmQuiet(path.dirname(home));
  }
});

test("connections that break with output on its way, or its receipts: the job's log has every line once", async () => {
  const co = await startCoordinator({ core: FAST_CORE });
  const net = await proxy(Number(new URL(co.url).port));
  const rw = startRealWorker(net.url, { workerId: "w-cut", env: FAST });
  try {
    await waitFor(() => online(co.c, "w-cut"), { timeoutMs: 30_000, what: "worker online" });
    const repo = makeRepo({ "job.js": "let i = 0; const t = setInterval(() => (console.log('line ' + i), ++i === 60 && clearInterval(t)), 100);\n" });
    const id = co.c.submitJob(shellJob({ kind: "git", url: repo.dir, ref: "main" }, "node job.js")).id;
    const lines = () => co.c.getLogs(id, 0, 1000).lines.map((l) => l.replace(/^\[stdout\] /, "")).filter((l) => /^line /.test(l));
    for (const [before, trouble] of [[3, net.drop], [25, net.mute]]) {
      await waitFor(() => lines().length >= before, { timeoutMs: 30_000, what: `${before} lines` });
      trouble();
      await sleep(700);
      net.cut();
      net.restore();
    }
    const [j] = await waitJobs(co.c, [id], 30_000);
    assert.equal(j.status, "passed", systemLog(co.c, id).join("\n"));
    assert.deepEqual(lines(), Array.from({ length: 60 }, (_, i) => `line ${i}`));
  } finally {
    await rw.stop();
    await net.close();
    await co.close();
  }
});

test("a worker killed (SIGKILL) mid-job moves its job to another worker; one killed and started again at once gives it up at once", async () => {
  const co = await startCoordinator({ core: FAST_CORE });
  const { repo } = jobRepo();
  let a = startRealWorker(co.url, { workerId: "w-a", env: FAST });
  let b;
  try {
    await waitFor(() => online(co.c, "w-a"), { timeoutMs: 30_000, what: "w-a online" });
    const id = co.c.submitJob(shellJob({ kind: "git", url: repo.dir, ref: "main" }, "node job.js")).id;
    await waitFor(() => onWorker(co.c, id, "w-a") && co.c.getLogs(id, 0, 1000).lines.some((l) => l.includes("first run")), { timeoutMs: 30_000, what: "first run on w-a" });
    b = startRealWorker(co.url, { workerId: "w-b", env: FAST });
    await waitFor(() => online(co.c, "w-b"), { timeoutMs: 30_000, what: "w-b online" });
    await kill(a);
    const [j] = await waitJobs(co.c, [id], 30_000);
    assert.equal(j.status, "passed", systemLog(co.c, id).join("\n"));
    assert.equal(j.workerId, "w-b");
    assert.ok(systemLog(co.c, id).some((l) => /requeued: worker w-a went offline/.test(l)), systemLog(co.c, id).join("\n"));
    assert.equal(co.c.getLogs(id, 0, 1000).lines.filter((l) => l.includes("second run")).length, 1, "run once on w-b");
    // The verdict says it ran twice, and why: the first attempt may have done part of the work.
    const v = jobView(co.c, co.c.getJob(id));
    assert.match(formatVerdict(v).split("\n")[0], /^passed: t shell\/run \(node job\.js\) on w-b in [\d.]+ s \(attempt 2: worker w-a went offline\)$/);
    assert.deepEqual([jobResult(v).attempts, jobResult(v).retriedBecause], [2, "worker w-a went offline"]);

    // A reboot: w-a starts again on its own folder before the coordinator noticed it was gone. It has no job, so the
    // one it had is taken back at once, not after the offline time.
    a = startRealWorker(co.url, { workerId: "w-a", env: FAST, home: a.home });
    await waitFor(() => online(co.c, "w-a"), { timeoutMs: 30_000, what: "w-a back" });
    await b.stop();
    b = undefined;
    const again = jobRepo();
    const id2 = co.c.submitJob(shellJob({ kind: "git", url: again.repo.dir, ref: "main" }, "node job.js")).id;
    await waitFor(() => onWorker(co.c, id2, "w-a") && co.c.getLogs(id2, 0, 1000).lines.some((l) => l.includes("first run")), { timeoutMs: 30_000, what: "first run of the second job" });
    const home = a.home;
    // Back before it would count as offline, however slowly the worker starts (Windows takes seconds).
    co.c.offlineAfterMs = 120_000;
    await kill(a);
    a = startRealWorker(co.url, { workerId: "w-a", env: FAST, home });
    const [j2] = await waitJobs(co.c, [id2], 30_000);
    assert.equal(j2.status, "passed", systemLog(co.c, id2).join("\n"));
    assert.ok(systemLog(co.c, id2).some((l) => /requeued: worker restarted without the job/.test(l)), systemLog(co.c, id2).join("\n"));
  } finally {
    await a.stop();
    await b?.stop();
    await co.close();
  }
});

test("a worker killed while it uploads artifacts: the verdict stands, nothing half-stored is kept, and the job says its artifacts were lost", async () => {
  const co = await startCoordinator({ core: FAST_CORE });
  const px = await proxy(co.port);
  const { repo } = jobRepo({ sleepMs: 0, bigMB: 48 });
  const a = startRealWorker(px.url, { workerId: "w-up", env: FAST });
  try {
    await waitFor(() => online(co.c, "w-up"), { timeoutMs: 30_000, what: "w-up online" });
    px.throttle(256 * 1024); // its upload crawls, so it is cut partway
    const id = co.c.submitJob(shellJob({ kind: "git", url: repo.dir, ref: "main" }, "node job.js", { artifacts: ["out/**"] })).id;
    const uploading = () => fs.existsSync(co.c.artifacts.dir) && fs.readdirSync(co.c.artifacts.dir).some((f) => f.startsWith(`.upload-${id}`));
    // Killed once the verdict is stored (the worker sends it before the artifacts) and the upload is under way.
    await waitFor(() => co.c.getJob(id)?.status !== "running" && co.c.getJob(id)?.status !== "queued", { timeoutMs: 60_000, what: "the verdict" });
    assert.equal(co.c.getJob(id).status, "passed", systemLog(co.c, id).join("\n") + co.c.getLogs(id, 0, 1000).lines.join("\n"));
    await waitFor(uploading, { timeoutMs: 60_000, what: "upload under way" });
    await kill(a);
    // The worker staying offline gives them up; a cut upload alone doesn't, as the worker would send it again.
    await waitFor(() => co.c.getJob(id).artifactRecord, { timeoutMs: 10_000, what: "artifacts given up on" });
    const rec = co.c.getJob(id).artifactRecord;
    assert.equal(rec.status, "failed");
    assert.match(rec.message, /^w-up went offline before its artifacts arrived; run the job again to get its artifacts$/);
    assert.ok(systemLog(co.c, id).some((l) => /artifacts lost: w-up went offline before they arrived/.test(l)));
    await waitFor(() => !uploading(), { timeoutMs: 30_000, what: "the cut upload's temp file gone" });
    assert.ok(!fs.existsSync(path.join(co.c.artifacts.dir, id)), "nothing of the cut upload is kept");
  } finally {
    await a.stop();
    await px.close();
    await co.close();
  }
});

test("an upload that overtakes its own result on a slow link is kept; one from an attempt that moved away is not", async () => {
  const co = await startCoordinator({ core: FAST_CORE });
  const fw = new FakeWorker(co.url, "w-race", { features: ["artifacts"], onJob: (j, f) => (f.running.add(j.jobId), f.send({ type: "job_started", jobId: j.jobId }), (f.job = j)) });
  try {
    await fw.connect();
    const id = co.c.submitJob(shellJob({ kind: "git", url: "x", ref: "main" }, "true", { artifacts: ["out/**"] })).id;
    await waitFor(() => fw.job?.jobId === id, { what: `job on w-race (${systemLog(co.c, id).join(" | ")})` });
    assert.equal(fw.job.attempt, 1, "the job message says which attempt it is");
    const post = (worker, attempt) =>
      fetch(`${co.url}/api/jobs/${id}/artifacts`, { method: "POST", headers: { "content-type": "application/json", "x-maison-worker": worker, ...(attempt ? { "x-maison-attempt": String(attempt) } : {}) }, body: JSON.stringify({ status: "none", message: "no files matched" }) });
    // From another worker, or an older one that doesn't say: refused while the job runs, as before.
    assert.equal((await post("w-other", 1)).status, 409);
    assert.equal((await post("w-race")).status, 409);
    assert.equal((await post("w-race", 2)).status, 409);
    // From this attempt, before its result: kept.
    assert.equal((await post("w-race", 1)).status, 200);
    assert.equal(co.c.getJob(id).artifactRecord.status, "none");
  } finally {
    await fw.close();
    await co.close();
  }
});

test("a job sent but never started (the worker came back without it) isn't an attempt: run once, its verdict says nothing of a retry", async () => {
  const co = await startCoordinator({ core: FAST_CORE });
  let lose = true;
  // The first time the job is lost on the way, as when the coordinator dies right after sending it; then it runs.
  const fw = new FakeWorker(co.url, "w-lost", { onJob: (j, f) => (lose ? (f.lostJob = j.jobId) : f.defaultJob(j)) });
  try {
    await fw.connect();
    const id = co.c.submitJob(shellJob({ kind: "git", url: "x", ref: "main" }, "true", { requirements: { workerId: "w-lost" } })).id;
    await waitFor(() => fw.lostJob === id, { what: "the job sent" });
    lose = false;
    fw.ws.terminate();
    await fw.connect({ runningJobs: [] });
    await waitFor(() => co.c.getJob(id).status === "passed", { what: `the job run (${systemLog(co.c, id).join(" | ")})` });
    const sys = systemLog(co.c, id);
    assert.ok(sys.some((l) => /^\[maison\] requeued before it started, so not counted as an attempt: worker restarted without the job$/.test(l)), sys.join("\n"));
    assert.deepEqual(sys.filter((l) => /^\[maison\] assigned to /.test(l)).map((l) => /\(attempt (\d+)\)/.exec(l)?.[1]), ["1", "1"]);
    const v = jobView(co.c, co.c.getJob(id));
    assert.equal(v.attempts, undefined, "one attempt");
    assert.equal(v.retriedBecause, undefined);
    assert.doesNotMatch(formatVerdict(v), /attempt/);
    assert.equal(jobResult(v).attempts, 1);
  } finally {
    await fw.close();
    await co.close();
  }
});

test("a job that a worker drops its connection on, each time it is given out, ends as an error after 5 hand-outs; the worker's other jobs run", async () => {
  const co = await startCoordinator({ core: FAST_CORE });
  let bad;
  let handed = 0;
  const fw = new FakeWorker(co.url, "w-drops", {
    onJob: (j, f) => {
      if (j.jobId !== bad) return f.defaultJob(j);
      handed++;
      // Gone as it receives it, back at once without it (as a worker that crashes on this job would be).
      f.ws.terminate();
      setTimeout(() => f.connect({ runningJobs: [] }).catch(() => {}), 20);
    },
  });
  try {
    await fw.connect();
    bad = co.c.submitJob(shellJob({ kind: "git", url: "x", ref: "main" }, "true", { requirements: { workerId: "w-drops" } })).id;
    await waitFor(() => co.c.getJob(bad).status === "error", { timeoutMs: 30_000, what: `the job given up (${systemLog(co.c, bad).join(" | ")})` });
    assert.equal(handed, 5, "given out 5 times");
    const j = co.c.getJob(bad);
    assert.match(j.error, /^the job was given out 5 times and never started; the last worker was w-drops \(worker restarted without the job\)$/);
    assert.equal(systemLog(co.c, bad).filter((l) => /assigned to /.test(l)).length, 5);
    // The worker itself is fine: the next job runs on it.
    const ok = co.c.submitJob(shellJob({ kind: "git", url: "x", ref: "main" }, "true", { requirements: { workerId: "w-drops" } })).id;
    await waitFor(() => co.c.getJob(ok).status === "passed", { what: "another job" });
  } finally {
    await fw.close();
    await co.close();
  }
});

test("a job's lines that come after its result, from the worker that ran it, are added to its log; from another worker, or later than a minute, they aren't", async () => {
  const co = await startCoordinator({ core: FAST_CORE });
  const onJob = (j, f) => (f.running.add(j.jobId), f.send({ type: "job_started", jobId: j.jobId }), (f.job = j));
  const fw = new FakeWorker(co.url, "w-late", { onJob });
  const other = new FakeWorker(co.url, "w-other", { onJob });
  try {
    await fw.connect();
    const id = co.c.submitJob(shellJob({ kind: "git", url: "x", ref: "main" }, "true", { requirements: { workerId: "w-late" } })).id;
    await waitFor(() => fw.job?.jobId === id, { what: `job on w-late (${systemLog(co.c, id).join(" | ")})` });
    fw.send({ type: "log", jobId: id, stream: "stdout", data: "first\n" });
    // The result first, then the lines it was held with: the last one without its newline.
    fw.done(id);
    await waitFor(() => co.c.getJob(id).status === "passed", { what: "the result" });
    fw.send({ type: "log", jobId: id, stream: "stdout", data: "second\nlast, no newline" });
    await other.connect();
    other.send({ type: "log", jobId: id, stream: "stdout", data: "not mine\n" });
    const lines = () => co.c.db.prepare("SELECT stream, line FROM logs WHERE job_id=? ORDER BY seq").all(id);
    await waitFor(() => lines().some((l) => l.line === "last, no newline"), { what: `the late lines (${JSON.stringify(lines())})` });
    // A minute after the result, nothing more.
    co.c.db.prepare("UPDATE jobs SET finished_at=? WHERE id=?").run(Date.now() - 61_000, id);
    fw.send({ type: "log", jobId: id, stream: "stdout", data: "too late\n" });
    await new Promise((r) => setTimeout(r, 300));
    const got = lines().filter((l) => l.stream === "stdout").map((l) => l.line);
    assert.deepEqual(got, ["first", "second", "last, no newline"]);
    assert.equal(co.c.getJob(id).status, "passed", "the verdict stands");
    // Nothing is kept in memory for a finished job, and the late lines still number on from its log.
    assert.equal(co.c.logSeq.has(id), false, "no line counter for a finished job");
    const seqs = co.c.db.prepare("SELECT seq FROM logs WHERE job_id=? ORDER BY seq").all(id).map((r) => r.seq);
    assert.deepEqual(seqs, seqs.map((_, i) => i), "one line number each, with no gap or repeat");
    assert.equal(co.c.db.prepare("SELECT log_lines n FROM jobs WHERE id=?").get(id).n, seqs.length);
    assert.equal(co.c.getLogs(id, 0, 100).totalLines, seqs.length);
  } finally {
    await fw.close();
    await other.close();
    await co.close();
  }
});

test("the network dropped briefly: the job carries on and nothing is requeued; dropped past the offline time: the job moves, the first copy is stopped, one result counts", async () => {
  const co = await startCoordinator({ core: FAST_CORE });
  const px = await proxy(co.port);
  const first = jobRepo({ sleepMs: 4000 });
  const a = startRealWorker(px.url, { workerId: "w-net", env: FAST });
  let b;
  try {
    await waitFor(() => online(co.c, "w-net"), { timeoutMs: 30_000, what: "w-net online" });
    const id = co.c.submitJob(shellJob({ kind: "git", url: first.repo.dir, ref: "main" }, "node job.js")).id;
    await waitFor(() => onWorker(co.c, id, "w-net"), { timeoutMs: 30_000, what: "running on w-net" });
    px.drop();
    await sleep(1000); // half the offline time
    px.restore();
    const [j] = await waitJobs(co.c, [id], 30_000);
    assert.equal(j.status, "passed", systemLog(co.c, id).join("\n"));
    assert.ok(!systemLog(co.c, id).some((l) => /requeued/.test(l)), systemLog(co.c, id).join("\n") + a.log());
    assert.equal(j.attempts, 1);

    // Past the offline time: the job goes to w-net2 (started once w-net has it), and w-net, back on the network,
    // stops its copy.
    const second = jobRepo({ sleepMs: 20_000 });
    const id2 = co.c.submitJob(shellJob({ kind: "git", url: second.repo.dir, ref: "main" }, "node job.js")).id;
    await waitFor(() => onWorker(co.c, id2, "w-net") && co.c.getLogs(id2, 0, 1000).lines.some((l) => l.includes("first run")), { timeoutMs: 30_000, what: "first run on w-net" });
    b = startRealWorker(co.url, { workerId: "w-net2", env: FAST });
    await waitFor(() => online(co.c, "w-net2"), { timeoutMs: 30_000, what: "w-net2 online" });
    px.drop();
    await sleep(6000);
    px.restore();
    const [j2] = await waitJobs(co.c, [id2], 30_000);
    assert.equal(j2.status, "passed", systemLog(co.c, id2).join("\n"));
    assert.equal(j2.workerId, "w-net2");
    assert.ok(systemLog(co.c, id2).some((l) => /requeued: worker w-net went offline/.test(l)), systemLog(co.c, id2).join("\n"));
    await waitFor(() => online(co.c, "w-net"), { timeoutMs: 40_000, what: "w-net back" });
    // w-net comes back and is told the job isn't its own any more: it stops its copy (the job's own process ends).
    const pid = Number(fs.readFileSync(second.mark, "utf8"));
    const alive = () => {
      try {
        return process.kill(pid, 0);
      } catch {
        return false;
      }
    };
    await waitFor(() => !alive(), { timeoutMs: 20_000, what: `w-net's copy (pid ${pid}) stopped` });
    assert.equal(co.c.getJob(id2).status, "passed", "the late copy changed nothing");
    assert.equal(co.c.getJob(id2).workerId, "w-net2");
  } finally {
    await a.stop();
    await b?.stop();
    await px.close();
    await co.close();
  }
});

test("the coordinator's disk full: a finished job's result waits on the worker and is stored once there is room; the API and health say so", async () => {
  const co = await startCoordinator({ core: FAST_CORE });
  const { repo } = jobRepo({ sleepMs: 1500 });
  const rw = startRealWorker(co.url, { workerId: "w-full", env: FAST });
  // The database refuses every write, as SQLite does when the disk has no room.
  const real = co.db.prepare.bind(co.db);
  let full = false;
  const err = () => Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13, errstr: "database or disk is full" });
  co.db.prepare = (sql) => {
    const st = real(sql);
    if (!/^\s*(INSERT|UPDATE|DELETE|REPLACE)/i.test(sql)) return st;
    return new Proxy(st, { get: (t, k) => (k === "run" && full ? () => { throw err(); } : typeof t[k] === "function" ? t[k].bind(t) : t[k]) });
  };
  try {
    await waitFor(() => online(co.c, "w-full"), { timeoutMs: 30_000, what: "worker online" });
    const id = co.c.submitJob(shellJob({ kind: "git", url: repo.dir, ref: "main" }, "node job.js")).id;
    await waitFor(() => onWorker(co.c, id, "w-full"), { timeoutMs: 30_000, what: "running" });
    const body = await apiJob(co.url, repo.dir, "true");
    full = true;
    await sleep(3000); // the job finishes on the worker meanwhile, and its result can't be stored
    assert.equal(co.c.getJob(id).status, "running", "not lost, not marked done");
    const r = await fetch(`${co.url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body });
    assert.equal(r.status, 507);
    assert.match((await r.json()).error, /the coordinator's disk is full .*free some space on it/);
    assert.match((await getJson(`${co.url}/healthz`)).problem ?? "", /disk is full/);
    assert.ok(online(co.c, "w-full"), "the worker stays connected");
    full = false;
    const [j] = await waitJobs(co.c, [id], 20_000);
    assert.equal(j.status, "passed", systemLog(co.c, id).join("\n"));
    assert.equal(j.attempts, 1, "stored when there was room, not run again");
    const ok = await fetch(`${co.url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body });
    assert.equal(ok.status, 201, "back to normal with no restart");
  } finally {
    full = false;
    await rw.stop();
    await co.close();
  }
});

test("a damaged database stops the start with what to do and changes nothing; a locked one is waited for", { skip: win && "the lock test holds a file Windows won't share" }, async () => {
  const base = tmpDir("bm-dbstart-");
  try {
    // Damaged.
    const home = path.join(base, "damaged");
    const port = await freePort();
    let co = await coordinatorProcess(home, port);
    await waitFor(async () => (await fetch(`${co.url}/healthz`).catch(() => ({ ok: false }))).ok, { timeoutMs: 30_000, what: "first start" });
    co.p.kill("SIGKILL");
    await co.exited;
    const file = path.join(home, "db", "maison.db");
    for (const f of [file + "-wal", file + "-shm"]) fs.rmSync(f, { force: true });
    fs.writeFileSync(file, Buffer.alloc(16384, 0x5a));
    const before = fs.readFileSync(file);
    co = await coordinatorProcess(home, port);
    assert.equal(await co.exited, 78, co.log());
    assert.match(co.log(), /the coordinator's database is damaged \(.*maison\.db\)\. Restore a backup with maison coordinator restore/);
    assert.doesNotMatch(co.log(), /at .*\.js:\d+/, "no stack trace");
    assert.ok(fs.readFileSync(file).equals(before), "the damaged file is left as it was");

    // Locked by another program for longer than one wait (5 s): the coordinator says so and starts once it's free.
    const home2 = path.join(base, "locked");
    const port2 = await freePort();
    co = await coordinatorProcess(home2, port2);
    await waitFor(async () => (await fetch(`${co.url}/healthz`).catch(() => ({ ok: false }))).ok, { timeoutMs: 30_000, what: "first start" });
    co.p.kill("SIGKILL");
    await co.exited;
    const holder = new DatabaseSync(path.join(home2, "db", "maison.db"));
    holder.exec("BEGIN EXCLUSIVE");
    co = await coordinatorProcess(home2, port2);
    // Held until the coordinator says it waits (it tries for 5 s first), however slowly it starts.
    await waitFor(() => /Waiting up to a minute/.test(co.log()), { timeoutMs: 40_000, what: `the coordinator waiting for the lock: ${co.log()}` });
    holder.exec("ROLLBACK");
    holder.close();
    await waitFor(async () => (await fetch(`${co.url}/healthz`).catch(() => ({ ok: false }))).ok, { timeoutMs: 30_000, what: "start once the lock is gone" });
    assert.match(co.log(), /the coordinator's database is locked by another program .* Waiting up to a minute/);
    co.p.kill("SIGKILL");
  } finally {
    rmQuiet(base);
  }
});

test("a worker's disk full: the job fails with \"ran out of space\", and the worker takes the next job", async () => {
  // A real full disk is a staging case; here the job fails as a write to a full disk does.
  const co = await startCoordinator({ core: FAST_CORE });
  const repo = makeRepo({ "job.js": "console.error(\"Error: ENOSPC: no space left on device, write\");\nprocess.exit(1);\n", "ok.js": "console.log('fine');\n" });
  const rw = startRealWorker(co.url, { workerId: "w-disk", env: FAST });
  try {
    await waitFor(() => online(co.c, "w-disk"), { timeoutMs: 30_000, what: "worker online" });
    const id = co.c.submitJob(shellJob({ kind: "git", url: repo.dir, ref: "main" }, "node job.js")).id;
    const [j] = await waitJobs(co.c, [id], 30_000);
    assert.equal(j.status, "failed");
    assert.match(String(j.summary?.errors?.[0]), /^the work folder on w-disk ran out of space \(\d+ MB free now in /);
    const next = co.c.submitJob(shellJob({ kind: "git", url: repo.dir, ref: "main" }, "node ok.js")).id;
    const [k] = await waitJobs(co.c, [next], 30_000);
    assert.equal(k.status, "passed", "the worker carries on");
  } finally {
    await rw.stop();
    await co.close();
  }
});

test("a worker that restarted before its artifacts were sent: the job says they were lost; one still sending is left alone", async () => {
  const co = await startCoordinator({ core: FAST_CORE });
  const done = (j, f) => f.send({ type: "job_done", jobId: j.jobId, status: "passed", exitCode: 0, durationMs: 5, summary: {} });
  let fw = new FakeWorker(co.url, "w-rs", { features: ["artifacts", "jobAck", "finishedJobs"], onJob: done });
  try {
    await fw.connect();
    const a = co.c.submitJob(shellJob({ kind: "git", url: "x", ref: "main" }, "true", { artifacts: ["out/**"] })).id;
    await waitFor(() => co.c.getJob(a)?.status === "passed", { what: "first verdict" });
    const b = co.c.submitJob(shellJob({ kind: "git", url: "x", ref: "main" }, "true", { artifacts: ["out/**"] })).id;
    await waitFor(() => co.c.getJob(b)?.status === "passed", { what: "second verdict" });
    await fw.close();
    // Back, still sending b's but not a's: it restarted after a's verdict.
    fw = new FakeWorker(co.url, "w-rs", { features: ["artifacts", "jobAck", "finishedJobs"], onJob: done, register: { uploadingJobs: [b] } });
    await fw.connect();
    await waitFor(() => co.c.getJob(a).artifactRecord, { what: "a's artifacts given up on" });
    assert.equal(co.c.getJob(a).artifactRecord.message, "w-rs restarted before its artifacts arrived; run the job again to get its artifacts");
    assert.equal(co.c.getJob(b).artifactRecord, undefined, "b's are still on their way");
  } finally {
    await fw.close();
    await co.close();
  }
});

test("a worker whose network drops during an upload, past the offline time, still gets to send it", async () => {
  const co = await startCoordinator({ core: { ...FAST_CORE, offlineAfterMs: 500, uploadGraceMs: 60_000 } });
  const done = (j, f) => f.send({ type: "job_done", jobId: j.jobId, status: "passed", exitCode: 0, durationMs: 5, summary: {} });
  const fw = new FakeWorker(co.url, "w-net", { features: ["artifacts", "jobAck", "finishedJobs"], onJob: done });
  try {
    await fw.connect();
    const id = co.c.submitJob(shellJob({ kind: "git", url: "x", ref: "main" }, "true", { artifacts: ["out/**"] })).id;
    await waitFor(() => co.c.getJob(id)?.status === "passed", { what: "the verdict" });
    await fw.close();
    await waitFor(() => co.c.workers.get("w-net").status === "offline", { what: "offline" });
    await sleep(600); // a few sweeps
    assert.equal(co.c.getJob(id).artifactRecord, undefined, "not given up on yet: the worker tries for 5 minutes");
  } finally {
    await fw.close();
    await co.close();
  }
});
