// A job pinned to a worker (requirements.workerId) that stays offline must not wait in the queue forever.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeWorker, shellJob, sleep, startCoordinator, waitFor, waitJobs } from "../helpers.mjs";
import { jobView } from "../../packages/coordinator/dist/core.js";
import { plainWait } from "../../packages/coordinator/dist/views.js";

const opts = { core: { offlineAfterMs: 200, sweepMs: 50, pinnedOfflineGraceMs: 800 } };

test("pinned job fails with 'worker <id> offline' after the grace period, and says why while it waits", async () => {
  const co = await startCoordinator(opts);
  const w = new FakeWorker(co.url, "gone");
  try {
    await w.connect();
    await w.close(); // worker disappears
    await sleep(400); // marked offline
    const id = co.c.submitJob(shellJob({ kind: "git", url: "x", ref: "main" }, "echo", { requirements: { workerId: "gone" } })).id;
    const waiting = jobView(co.c, co.c.getJob(id));
    assert.equal(waiting.status, "queued");
    assert.match(String(waiting.waitingBecause), /worker gone (is )?offline/);
    const [j] = await waitJobs(co.c, [id], 10_000);
    assert.equal(j.status, "failed");
    assert.equal(j.error, "worker gone offline");
  } finally {
    await co.close();
  }
});

test("pinned job to a worker that was never seen also fails after the grace period", async () => {
  const co = await startCoordinator(opts);
  try {
    const id = co.c.submitJob(shellJob({ kind: "git", url: "x", ref: "main" }, "echo", { requirements: { workerId: "nobody" } })).id;
    const [j] = await waitJobs(co.c, [id], 10_000);
    assert.equal(j.status, "failed");
    assert.equal(j.error, "worker nobody offline");
  } finally {
    await co.close();
  }
});

test("pinned job waits (and then runs) if the worker comes back within the grace period", async () => {
  // A grace with room for a slow reconnect (a loaded Windows machine took longer than 800 ms less the 500 ms here).
  const co = await startCoordinator({ core: { ...opts.core, pinnedOfflineGraceMs: 5000 } });
  const w = new FakeWorker(co.url, "blip");
  try {
    await w.connect();
    await w.close();
    await sleep(300);
    const id = co.c.submitJob(shellJob({ kind: "git", url: "x", ref: "main" }, "echo", { requirements: { workerId: "blip" } })).id;
    await sleep(200);
    await w.connect();
    const [j] = await waitJobs(co.c, [id], 10_000);
    assert.equal(j.status, "passed");
  } finally {
    await w.close();
    await co.close();
  }
});

test("a job whose only machines are off ends after a day and names them; one that a busy machine can run waits on", async () => {
  const src = { kind: "git", url: "x", ref: "main" };
  const co = await startCoordinator({ core: { offlineAfterMs: 200, sweepMs: 50, nobodyMs: 1500 } });
  const mac = new FakeWorker(co.url, "mac", { features: ["shards"], info: { os: { family: "macos", version: "test", arch: "arm64" } } });
  // It never finishes what it has: the second job there waits for its slot.
  const box = new FakeWorker(co.url, "box", { maxJobs: 1, onJob: (j, w) => w.send({ type: "job_started", jobId: j.jobId }) });
  const beat = setInterval(() => box.heartbeat(), 50);
  const submit = (os, more = {}) => co.c.submitJob({ ...shellJob(src, "echo", { requirements: { os } }), ...more }).id;
  try {
    await mac.connect();
    await box.connect();
    await mac.close();
    await waitFor(() => co.c.workers.get("mac").status === "offline", { what: "the mac to be off" });
    submit("linux");
    const waits = submit("linux");
    const pieces = [0, 1].map((i) => submit("macos", { groupId: "g-00000000d1", shard: { index: i, count: 2, start: i, end: i } }));
    const t0 = Date.now();
    assert.match(co.c.explainQueued(co.c.getJob(pieces[0])), /^1 matching worker\(s\), none online: mac; the job ends when that lasts 2 s$/);
    assert.equal(plainWait(co.c, co.c.getJob(pieces[0])), "The machines that can run it are offline: mac. The job ends if that lasts 2 s.");
    for (const j of await waitJobs(co.c, pieces, 10_000)) {
      assert.deepEqual([j.status, j.error], ["failed", "no machine could run it for 2 s"]);
      assert.deepEqual(j.summary.errors, ["no machine could run it for 2 s: 1 matching worker(s), none online: mac"]);
    }
    assert.ok(Date.now() - t0 >= 1400, "not before");
    assert.equal(co.c.getJob(waits).status, "queued", "its machine is on");
    // A machine that comes in between starts the time anew, and takes the job.
    const late = submit("macos");
    await sleep(700);
    await mac.connect();
    assert.equal((await waitJobs(co.c, [late], 10_000))[0].status, "passed");
  } finally {
    clearInterval(beat);
    await mac.close();
    await box.close();
    await co.close();
  }
});

test("the day a job waits for a machine is its own: another job, a machine that had it or one that drops out don't change it", async () => {
  const src = { kind: "git", url: "x", ref: "main" };
  const co = await startCoordinator({ core: { offlineAfterMs: 200, sweepMs: 50, nobodyMs: 1500 } });
  const box = new FakeWorker(co.url, "box", { maxJobs: 1, onJob: (j, w) => (w.running.add(j.jobId), w.send({ type: "job_started", jobId: j.jobId })) }); // (without "artifacts")
  let beating = true;
  const beat = setInterval(() => beating && box.heartbeat(), 50);
  const submit = (more) => co.c.submitJob({ ...shellJob(src, "echo"), ...more }).id;
  try {
    await box.connect();
    const runs = submit();
    await waitFor(() => co.c.getJob(runs).status === "running", { what: "the first job to run" });
    // Alike but for the files it keeps, which box can't: only that one ends.
    const files = submit({ artifacts: ["out/*"] });
    const plain = submit();
    const [j] = await waitJobs(co.c, [files], 10_000);
    assert.equal(j.error, "no machine could run it for 2 s");
    assert.equal(co.c.getJob(plain).status, "queued");
    // Its machine is on and can't run it, then drops out: the time goes on.
    const pinned = submit({ requirements: { workerId: "box", os: "macos" } });
    await waitFor(() => co.c.nobody.has(pinned), { what: "the pinned job to be counted" });
    const since = co.c.nobody.get(pinned);
    // One that a machine had since the last look starts anew when it has to wait again.
    co.c.nobody.set(runs, since);
    co.c.requeue(runs, "its machine went to sleep");
    assert.ok(!co.c.nobody.has(runs));
    beating = false;
    await box.close();
    await waitFor(() => co.c.workers.get("box").status === "offline", { what: "box to be off" });
    await sleep(300);
    assert.equal(co.c.nobody.get(pinned), since);
  } finally {
    clearInterval(beat);
    await box.close();
    await co.close();
  }
});
