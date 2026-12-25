// Coordinator-side deadline, heartbeat reconciliation, and cancellable/time-limited source preparation.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { FakeWorker, shellJob, sleep, startCoordinator, startRealWorker, systemLog, waitFor, waitJobs } from "../helpers.mjs";

const black = { kind: "git", url: "x", ref: "main" };

test("coordinator times out a job whose worker never reports back", async () => {
  const co = await startCoordinator({ core: { sweepMs: 100, deadlineGraceMs: 300 } });
  const cancels = [];
  const w = new FakeWorker(co.url, "silent", { features: ["artifacts"], onJob: (j, fw) => fw.running.add(j.jobId) });
  try {
    await w.connect();
    w.ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.type === "cancel") cancels.push(m.jobId);
    });
    const id = co.c.submitJob(shellJob(black, "echo", { timeoutSec: 1, artifacts: ["out/**"] })).id;
    const [j] = await waitJobs(co.c, [id], 10_000);
    assert.equal(j.status, "timeout");
    // An update of that machine doesn't wait for files that nobody will send.
    await waitFor(() => !co.c.filesComing("silent"), { timeoutMs: 2_000, what: "its files given up" });
    assert.match(co.c.getJob(id).artifactRecord.message, /never said how the job ended/);
    // The cancel frame crosses the WebSocket after the status changes: wait for it.
    await waitFor(() => cancels.includes(id), { timeoutMs: 5_000, what: "the worker told to cancel" });
  } finally {
    await w.close();
    await co.close();
  }
});

test("a job the worker no longer reports in heartbeats is requeued", async () => {
  const co = await startCoordinator({ core: { missingGraceMs: 0 } });
  let n = 0;
  const w = new FakeWorker(co.url, "forgetful", { lossless: true, onJob: (j, fw) => (n++ === 0 ? undefined /* lost */ : fw.defaultJob(j)) });
  try {
    await w.connect();
    const id = co.c.submitJob(shellJob(black)).id;
    await waitFor(() => n === 1, { what: "first dispatch" });
    w.heartbeat(); // job missing once
    await sleep(50);
    w.heartbeat(); // twice -> requeued and dispatched again
    const [j] = await waitJobs(co.c, [id], 10_000);
    assert.equal(j.status, "passed", systemLog(co.c, id).join("\n"));
    // Lost before it started: requeued, and not counted as an attempt.
    assert.ok(systemLog(co.c, id).some((l) => /requeued before it started, so not counted as an attempt: .*not running/.test(l)), systemLog(co.c, id).join("\n"));
  } finally {
    await w.close();
    await co.close();
  }
});

/** An HTTP server that accepts connections and never answers: a git fetch from it hangs. */
async function blackHole() {
  const socks = new Set();
  const s = http.createServer(() => {});
  s.on("connection", (c) => socks.add(c));
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${s.address().port}/repo.git`, close: () => (socks.forEach((c) => c.destroy()), new Promise((r) => s.close(r))) };
}

test("real worker: timeoutSec covers source preparation (hung git fetch)", async () => {
  const co = await startCoordinator();
  const bh = await blackHole();
  const rw = startRealWorker(co.url, { workerId: "real-c4a" });
  try {
    await waitFor(() => co.c.workers.get("real-c4a")?.status === "online", { timeoutMs: 30_000, what: "worker online" });
    const t0 = Date.now();
    const id = co.c.submitJob(shellJob({ kind: "git", url: bh.url, ref: "main" }, "echo", { timeoutSec: 2 })).id;
    const [j] = await waitJobs(co.c, [id], 20_000);
    assert.equal(j.status, "timeout", systemLog(co.c, id).join("\n"));
    assert.ok(Date.now() - t0 < 10_000, `took ${Date.now() - t0} ms`);
  } finally {
    await rw.stop();
    await bh.close();
    await co.close();
  }
});

test("real worker: cancel interrupts source preparation", async () => {
  const co = await startCoordinator();
  const bh = await blackHole();
  const rw = startRealWorker(co.url, { workerId: "real-c4b" });
  try {
    await waitFor(() => co.c.workers.get("real-c4b")?.status === "online", { timeoutMs: 30_000, what: "worker online" });
    const id = co.c.submitJob(shellJob({ kind: "git", url: bh.url, ref: "main" }, "echo", { timeoutSec: 600 })).id;
    await waitFor(() => systemLog(co.c, id).some((l) => l.includes("fetching")), { what: "fetch start" });
    co.c.cancelJob(id);
    const [j] = await waitJobs(co.c, [id], 10_000);
    assert.equal(j.status, "cancelled");
    assert.notEqual(j.summary?.note, "worker did not confirm cancel");
    // The worker must be free again right away.
    await waitFor(() => co.c.workers.get("real-c4b").running.size === 0, { what: "slot freed" });
  } finally {
    await rw.stop();
    await bh.close();
    await co.close();
  }
});
