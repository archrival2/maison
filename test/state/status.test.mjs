// /api/status (for the dashboard) and the per-job timing breakdown.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeWorker, makeRepo, shellJob, startCoordinator, startRealWorker, waitFor, waitJobs } from "../helpers.mjs";

const getStatus = async (url) => {
  const r = await fetch(`${url}/api/status`);
  assert.equal(r.status, 200);
  return r.json();
};

test("status lists workers with slots, CPU, version and up-to-date flag, queue with reasons", async () => {
  const co = await startCoordinator();
  const w = new FakeWorker(co.url, "busy", { runMs: 1e9, maxJobs: 2 });
  try {
    await w.connect();
    w.heartbeat({ cpu: 0.42 });
    const running = co.c.submitJob(shellJob({ kind: "git", url: "x", ref: "main" }, "echo", { requirements: { workerId: "busy" } })).id;
    const queued = co.c.submitJob(shellJob({ kind: "git", url: "x", ref: "main" }, "echo", { requirements: { os: "windows" } })).id;
    await waitFor(() => w.running.has(running), { what: "dispatch" });
    w.heartbeat({ cpu: 0.42 });
    await waitFor(async () => (await getStatus(co.url)).workers?.[0]?.cpu === 42, { what: "cpu in status" });
    const s = await getStatus(co.url);
    const ws = s.workers[0];
    assert.equal(ws.id, "busy");
    assert.deepEqual(ws.slots, { used: 1, max: 2 });
    assert.equal(typeof ws.upToDate, "boolean");
    assert.ok(ws.version);
    assert.ok(typeof ws.lastSeenSec === "number");
    assert.ok(s.coordinator.version && s.coordinator.commit);
    const q = s.queue.find((x) => x.id === queued);
    assert.ok(q && q.why, JSON.stringify(s.queue));
    const r = s.jobs.find((x) => x.id === running);
    assert.equal(r.status, "running");
    assert.equal(r.slot, 0);
    assert.equal(r.worker, "busy");
  } finally {
    await w.close();
    await co.close();
  }
});

test("finished jobs carry queue / getting-the-code / build / test timings (real worker)", async () => {
  const co = await startCoordinator();
  const repo = makeRepo();
  const rw = startRealWorker(co.url, { workerId: "timed" });
  try {
    await waitFor(() => co.c.workers.get("timed")?.status === "online", { timeoutMs: 30_000, what: "worker online" });
    const id = co.c.submitJob(shellJob({ kind: "git", url: repo.dir, ref: "main" }, `node -e "setTimeout(() => {}, 300)"`)).id;
    await waitJobs(co.c, [id], 30_000);
    const s = await getStatus(co.url);
    const j = s.jobs.find((x) => x.id === id);
    assert.equal(j.status, "passed");
    const t = j.timings;
    assert.ok(t, JSON.stringify(j));
    for (const k of ["queueMs", "prepMs", "buildMs", "testMs"]) assert.equal(typeof t[k], "number", k);
    assert.ok(t.prepMs > 0, "getting the code took some time");
    assert.ok(t.buildMs >= 250, `the command step counts as build: ${t.buildMs}`);
    const view = await (await fetch(`${co.url}/api/jobs/${id}`)).json();
    assert.ok(view.timings && typeof view.timings.prepSec === "number", JSON.stringify(view));
  } finally {
    await rw.stop();
    await co.close();
  }
});
