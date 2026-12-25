// Queued jobs must not die with "gave up after N attempts" when a slot frees up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeWorker, makeRepo, shellJob, startCoordinator, startRealWorker, systemLog, waitFor, waitJobs } from "../helpers.mjs";

test("more jobs than slots all complete when the worker frees its slot after job_done (slow cleanup)", async () => {
  // Short reject backoff keeps the test fast; the behaviour under test (no lost jobs, no burnt attempts) is the same.
  const co = await startCoordinator({ core: { rejectBackoffMs: 300 } });
  const w = new FakeWorker(co.url, "slow-cleanup", { runMs: 20, cleanupMs: 150, maxJobs: 1 });
  try {
    await w.connect();
    const ids = Array.from({ length: 5 }, () => co.c.submitJob(shellJob({ kind: "git", url: "x", ref: "main" })).id);
    const jobs = await waitJobs(co.c, ids, 30_000);
    assert.deepEqual(
      jobs.map((j) => [j.id, j.status, j.error ?? ""]),
      ids.map((id) => [id, "passed", ""]),
    );
    // Rejections for lack of a slot are not failures of the job: they must not burn attempts.
    for (const j of jobs) assert.ok(j.attempts <= 1, `${j.id} used ${j.attempts} attempts`);
  } finally {
    await w.close();
    await co.close();
  }
});

test("a worker that reports a job the coordinator requeued gets it back instead of a reject loop", async () => {
  const co = await startCoordinator();
  const w = new FakeWorker(co.url, "reconnecting", { runMs: 400, maxJobs: 1 });
  try {
    await w.connect();
    const id = co.c.submitJob(shellJob({ kind: "git", url: "x", ref: "main" })).id;
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(co.c.getJob(id).status, "running");
    // Simulate the coordinator giving up on the worker (missed heartbeats) while the job still runs there.
    co.c.workers.get("reconnecting").seen = -Infinity;
    co.c["sweep"]();
    assert.equal(co.c.getJob(id).status, "queued");
    await w.connect(); // re-registers, reporting the job as running
    const [j] = await waitJobs(co.c, [id], 10_000);
    assert.equal(j.status, "passed", JSON.stringify(j));
    assert.equal(w.rejections.length, 0, "worker should not have been sent its own running job again");
  } finally {
    await w.close();
    await co.close();
  }
});

test("real worker with one slot runs a burst of jobs without rejecting any", async () => {
  const co = await startCoordinator();
  const repo = makeRepo();
  const rw = startRealWorker(co.url, { workerId: "real-c1", maxJobs: 1 });
  try {
    await waitFor(() => co.c.workers.get("real-c1")?.status === "online", { timeoutMs: 30_000, what: "worker online" });
    const ids = Array.from({ length: 4 }, (_, i) => co.c.submitJob(shellJob({ kind: "git", url: repo.dir, ref: "main" }, `echo job${i}`)).id);
    const jobs = await waitJobs(co.c, ids, 60_000);
    for (const j of jobs) {
      assert.equal(j.status, "passed", `${j.id}: ${JSON.stringify(j)}\n${systemLog(co.c, j.id).join("\n")}`);
      const rejected = systemLog(co.c, j.id).filter((l) => /requeued: rejected/.test(l));
      assert.deepEqual(rejected, [], `${j.id} was rejected by the worker`);
    }
  } finally {
    await rw.stop();
    await co.close();
  }
});
