// The coordinator was off, stood still, or couldn't hear a machine: it judges by what it saw, not by the clock.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";
import { openDb } from "../../packages/coordinator/dist/db.js";
import { FakeWorker, shellJob, rmQuiet, sleep, startCoordinator, systemLog, tmpDir, waitFor, waitJobs } from "../helpers.mjs";

const src = { kind: "git", url: "x", ref: "main" };
const start = (j, w) => (w.running.add(j.jobId), w.send({ type: "job_started", jobId: j.jobId }));
const jobsSent = (w, id) => w.received.filter((m) => m.type === "job" && m.job.jobId === id).length;

test("the coordinator was away for longer than a job's limit: the result still counts, and a job for one machine still waits for it", async () => {
  let co = await startCoordinator();
  const w = new FakeWorker(co.url, "w1", { lossless: true, onJob: start });
  try {
    await w.connect();
    const [ran, waits] = [1, 2].map(() => co.c.submitJob(shellJob(src, "x", { timeoutSec: 60, requirements: { workerId: "w1" } })).id);
    await waitFor(() => co.c.getJob(ran).status === "running" && w.running.has(ran), { what: "the first job running" });
    await w.close();
    await co.close({ keep: true });
    // 20 minutes go by; the worker finishes meanwhile.
    const db = openDb(path.join(co.home, "db"));
    const back = 20 * 60_000;
    db.prepare("UPDATE jobs SET created_at=created_at-?, started_at=started_at-?").run(back, back);
    db.prepare("UPDATE workers SET last_seen=last_seen-?").run(back);
    db.close();
    w.running.clear();
    w.sendResultsOnline = false;
    w.done(ran);
    w.sendResultsOnline = true;
    co = await startCoordinator({ home: co.home, core: { sweepMs: 50 } });
    await sleep(400); // several looks at the jobs before the worker is back
    assert.deepEqual([ran, waits].map((id) => co.c.getJob(id).status), ["running", "queued"]);
    w.url = co.url;
    await w.connect();
    const [j] = await waitJobs(co.c, [ran], 5000);
    assert.equal(j.status, "passed");
    await waitFor(() => co.c.getJob(waits).status === "running", { what: "the waiting job given out" });
  } finally {
    await w.close();
    await co.close();
  }
});

test("the coordinator itself stands still for longer than the offline time: no machine is dropped, no job runs again", async () => {
  const co = await startCoordinator({ core: { offlineAfterMs: 1000, sweepMs: 100, deadlineGraceMs: 0 } });
  const w = new FakeWorker(co.url, "w1", { onJob: start });
  await w.connect();
  const beat = setInterval(() => w.heartbeat(), 100);
  try {
    const id = co.c.submitJob(shellJob(src, "x", { timeoutSec: 2 })).id;
    await waitFor(() => w.running.has(id), { what: "the job running" });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2500);
    await sleep(300);
    assert.equal(co.c.workers.get("w1").status, "online");
    assert.equal(co.c.getJob(id).status, "running", systemLog(co.c, id).join("\n"));
    assert.equal(jobsSent(w, id), 1);
  } finally {
    clearInterval(beat);
    await w.close();
    await co.close();
  }
});

test("a machine whose heartbeats wait behind a long log is alive while the log comes in", async () => {
  const co = await startCoordinator({ core: { offlineAfterMs: 1000, sweepMs: 100 } });
  const w = new FakeWorker(co.url, "w1", { onJob: start });
  let log;
  try {
    await w.connect();
    const id = co.c.submitJob(shellJob(src)).id;
    await waitFor(() => w.running.has(id), { what: "the job running" });
    log = setInterval(() => w.send({ type: "log", jobId: id, stream: "stdout", data: "line\n" }), 100);
    await sleep(2500);
    assert.equal(co.c.workers.get("w1").status, "online");
    clearInterval(log);
    await waitFor(() => co.c.workers.get("w1").status === "offline", { timeoutMs: 10_000, what: "a silent machine noticed" });
  } finally {
    clearInterval(log);
    await w.close();
    await co.close();
  }
});

for (const first of ["files", "result"])
  test(`a job that ends while its machine is cut off keeps its files and runs once (its ${first} come back first)`, async () => {
    const co = await startCoordinator({ core: { offlineAfterMs: 400, sweepMs: 50 } });
    const w = new FakeWorker(co.url, "w1", { lossless: true, features: ["artifacts", "jobAck"], onJob: start });
    const files = (attempt) =>
      fetch(`${co.url}/api/jobs/${id}/artifacts`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-maison-worker": "w1", "x-maison-attempt": String(attempt) },
        body: JSON.stringify({ status: "none", message: "nothing matched" }),
      }).then((r) => r.status);
    let id;
    try {
      await w.connect();
      id = co.c.submitJob({ ...shellJob(src), artifacts: ["out/**"] }).id;
      await waitFor(() => systemLog(co.c, id).some((l) => /started on/.test(l)), { what: "the job running" });
      w.ws.terminate();
      w.running.clear();
      w.done(id);
      await waitFor(() => co.c.getJob(id).status === "queued", { what: "the job taken back" });
      if (first === "files") {
        assert.equal(await files(2), 409, "another attempt's files are refused");
        assert.equal(await files(1), 200);
      }
      await w.connect({ runningJobs: [] });
      const [j] = await waitJobs(co.c, [id], 5000);
      if (first === "result") assert.equal(await files(1), 200);
      assert.equal(j.status, "passed");
      assert.equal(co.c.getJob(id).artifactRecord?.message, "nothing matched");
      assert.equal(jobsSent(w, id), 1, "given out once");
    } finally {
      await w.close();
      await co.close();
    }
  });

test("a split job whose last step was due while the coordinator was away for hours still ends", async () => {
  let co = await startCoordinator();
  const plugin = [...co.c.defs.plugins.values()].find((r) => r.join && !r.split.machines);
  const spec = { name: plugin.name, hash: plugin.hash, params: {}, split: "range", gpu: false, key: "plugin:x", unit: "frame", units: "frames", title: plugin.name };
  const w = new FakeWorker(co.url, "w1", { features: ["artifacts"], register: { uploadingJobs: [] } });
  try {
    await w.connect();
    const at = Date.now() - 5 * 3600_000;
    // Two pieces that passed; the files of one never came.
    const ids = [0, 1].map((n) => {
      const id = co.c.submitJob({ ...shellJob(src), groupId: "g-00000000aa", plugin: spec, shard: { index: n, count: 2, start: n, end: n }, artifacts: ["**"], requirements: { labels: ["nobody"] } }).id;
      co.db.prepare("UPDATE jobs SET status='passed', worker_id='w1', created_at=?, finished_at=?, artifacts=? WHERE id=?").run(at, at, n ? null : JSON.stringify({ status: "stored", files: 1, bytes: 1 }), id);
      return id;
    });
    await w.close();
    await co.close({ keep: true });
    co = await startCoordinator({ home: co.home });
    w.url = co.url;
    await w.connect(); // it sends nothing any more: the files are lost
    assert.equal(co.c.getJob(ids[1]).artifactRecord?.status, "failed");
    await waitFor(() => co.c.groupJobs("g-00000000aa").some((j) => j.plugin?.stage === "join"), { timeoutMs: 15_000, what: "the last step" });
  } finally {
    await w.close();
    await co.close();
  }
});

test("files that came while their job still counted as running are kept when it is taken back and re-adopted", async () => {
  const co = await startCoordinator({ core: { offlineAfterMs: 400, sweepMs: 50 } });
  const w = new FakeWorker(co.url, "w1", { lossless: true, features: ["artifacts", "jobAck"], onJob: start });
  try {
    await w.connect();
    const id = co.c.submitJob({ ...shellJob(src), artifacts: ["out/**"] }).id;
    await waitFor(() => systemLog(co.c, id).some((l) => /started on/.test(l)), { what: "the job running" });
    w.ws.terminate();
    w.running.clear();
    w.done(id);
    const r = await fetch(`${co.url}/api/jobs/${id}/artifacts`, { method: "POST", headers: { "content-type": "application/json", "x-maison-worker": "w1", "x-maison-attempt": "1" }, body: JSON.stringify({ status: "none", message: "sent" }) });
    assert.equal(r.status, 200);
    await waitFor(() => co.c.getJob(id).status === "queued", { what: "the job taken back" });
    await w.connect({ runningJobs: [] });
    await waitJobs(co.c, [id], 5000);
    assert.equal(co.c.getJob(id).artifactRecord?.message, "sent");
  } finally {
    await w.close();
    await co.close();
  }
});

test("files still coming in when their job is given to another worker don't replace that worker's", async () => {
  const co = await startCoordinator({ core: { offlineAfterMs: 400, sweepMs: 50 } });
  const w1 = new FakeWorker(co.url, "w1", { features: ["artifacts"], onJob: start });
  const w2 = new FakeWorker(co.url, "w2", { features: ["artifacts"], onJob: start });
  const dir = tmpDir("bm-moved-");
  fs.writeFileSync(path.join(dir, "out.txt"), "from w1");
  const tar = zlib.gzipSync(execFileSync("tar", ["-C", dir, "-cf", "-", "out.txt"], { windowsHide: true }));
  try {
    await w1.connect();
    const id = co.c.submitJob({ ...shellJob(src), artifacts: ["out.txt"] }).id;
    await waitFor(() => systemLog(co.c, id).some((l) => /started on/.test(l)), { what: "the job running" });
    w1.ws.terminate();
    await waitFor(() => co.c.getJob(id).status === "queued", { what: "the job taken back" });
    const req = http.request(`${co.url}/api/jobs/${id}/artifacts`, { method: "POST", headers: { "content-type": "application/octet-stream", "x-maison-encoding": "gzip", "x-maison-worker": "w1", "x-maison-attempt": "1" } });
    const answer = new Promise((resolve, reject) => req.on("response", (r) => (r.resume(), resolve(r.statusCode))).on("error", reject));
    req.write(tar.subarray(0, 10));
    await sleep(200);
    await w2.connect();
    await waitFor(() => co.c.getJob(id).workerId === "w2", { what: "the job on the other worker" });
    req.end(tar.subarray(10));
    assert.equal(await answer, 409);
    assert.equal(co.c.getJob(id).artifactRecord, undefined);
  } finally {
    await w1.close();
    await w2.close();
    await co.close();
    rmQuiet(dir);
  }
});

test("a job whose machine goes, or whose time ends, while the database is locked isn't forgotten", async () => {
  const co = await startCoordinator({ core: { offlineAfterMs: 600, sweepMs: 50, deadlineGraceMs: 0 } });
  co.db.exec("PRAGMA busy_timeout=1");
  const locked = async (ms) => {
    const other = openDb(path.join(co.home, "db"));
    other.exec("BEGIN IMMEDIATE");
    await sleep(ms);
    other.exec("ROLLBACK");
    other.close();
  };
  const gone = new FakeWorker(co.url, "gone", { onJob: start });
  const silent = new FakeWorker(co.url, "silent", { onJob: start });
  await gone.connect();
  await silent.connect();
  const beat = setInterval(() => silent.heartbeat(), 100);
  try {
    const submit = (workerId, timeoutSec) => co.c.submitJob(shellJob(src, "x", { timeoutSec, requirements: { workerId } })).id;
    const [a, b] = [submit("gone", 600), submit("silent", 1)];
    await waitFor(() => gone.running.has(a) && silent.running.has(b), { what: "both running" });
    gone.ws.terminate();
    await locked(1500);
    await waitFor(() => co.c.getJob(a).status === "queued", { timeoutMs: 5000, what: "the lost machine's job given back" });
    await waitFor(() => co.c.getJob(b).status === "timeout", { timeoutMs: 5000, what: "the late job ended" });
  } finally {
    clearInterval(beat);
    await gone.close();
    await silent.close();
    await co.close();
  }
});
