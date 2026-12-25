// The duration model. Estimates per (repo, job, worker) from passed runs only, warm and cold runs apart,
// so a worker's first (cold) run doesn't brand it slow; the scheduler picks the earliest expected finish,
// waits for a busy worker when that is clearly sooner, and explains its choice in the job log.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeWorker, shellJob, sleep, startCoordinator, systemLog, waitFor, waitJobs } from "../helpers.mjs";

const SRC = { kind: "git", url: "x", ref: "main" };

/** A fake worker that reports scripted durations: plan(n) gives the n-th job's { ms, workspace, status }. */
function scripted(co, id, bench, plan, runMs = 20) {
  let n = 0;
  return new FakeWorker(co.url, id, {
    info: { benchScore: bench },
    onJob: (job, fw) => {
      const p = plan(n++);
      fw.running.add(job.jobId);
      fw.send({ type: "job_started", jobId: job.jobId });
      if (p.hang) return;
      setTimeout(() => {
        fw.running.delete(job.jobId);
        fw.send({
          type: "job_done",
          jobId: job.jobId,
          status: p.status ?? "passed",
          exitCode: p.status === "failed" ? 1 : 0,
          durationMs: p.ms,
          summary: { failures: [], errors: [], steps: [], ...(p.workspace ? { workspace: p.workspace } : {}) },
        });
      }, runMs).unref();
    },
  });
}

const on = (id, over = {}) => shellJob(SRC, "make", { repoName: "app", requirements: { workerId: id }, ...over });
const any = (over = {}) => shellJob(SRC, "make", { repoName: "app", ...over });
async function run(co, spec) {
  const [j] = await waitJobs(co.c, [co.c.submitJob(spec).id], 10_000);
  assert.equal(j.status === "passed" || j.status === "failed", true, JSON.stringify(j));
  return j;
}
const assigned = (co, id) => systemLog(co.c, id).find((l) => /assigned to/.test(l)) ?? "";

test("a worker whose first run was cold is still chosen later when it is the fastest warm option", async () => {
  const co = await startCoordinator();
  // fast: twice slow's benchmark. Its first run of the repo was cold (60 s, new workspace); then warm runs of 4 s.
  const fast = scripted(co, "fast", 2000, (n) => (n === 0 ? { ms: 60_000, workspace: "clean" } : { ms: 4000, workspace: "warm" }));
  const slow = scripted(co, "slow", 1000, () => ({ ms: 10_000, workspace: "warm" }));
  try {
    await fast.connect();
    await slow.connect();
    await run(co, on("fast"));
    for (let i = 0; i < 3; i++) await run(co, on("slow"));
    const j = await run(co, any());
    assert.equal(j.workerId, "fast", `the cold first run must not decide: ${assigned(co, j.id)}`);
    // Its warm estimate comes from slow's warm runs scaled by benchmark (10 s × 1000/2000).
    assert.match(assigned(co, j.id), /^\[maison\] assigned to fast: expected 5\.0 s \(warm\), slow expected 10\.0 s \(warm\)/);
    const k = await run(co, any());
    assert.equal(k.workerId, "fast", assigned(co, k.id));
  } finally {
    await fast.close();
    await slow.close();
    await co.close();
  }
});

test("failed runs and other commands don't count: a 1 s compile error doesn't make a worker look fast", async () => {
  const co = await startCoordinator();
  const a = scripted(co, "a", 1000, () => ({ ms: 10_000, workspace: "warm" }));
  const b = scripted(co, "b", 1000, (n) => (n < 2 ? { ms: 1000, workspace: "warm", status: "failed" } : { ms: 12_000, workspace: "warm" }));
  try {
    await a.connect();
    await b.connect();
    for (let i = 0; i < 2; i++) await run(co, on("a"));
    for (let i = 0; i < 4; i++) await run(co, on("b"));
    // A different command on b, quick and passed, belongs to another estimate.
    for (let i = 0; i < 3; i++) await run(co, on("b", { command: "make lint" }));
    const j = await run(co, any());
    assert.equal(j.workerId, "a", assigned(co, j.id));
  } finally {
    await a.close();
    await b.close();
    await co.close();
  }
});

test("a job waits for a busy worker when it is expected to finish clearly sooner there, and the log says why", async () => {
  const co = await startCoordinator();
  const fast = scripted(co, "fast", 2000, () => ({ ms: 2000, workspace: "warm" }), 600);
  const slow = scripted(co, "slow", 500, () => ({ ms: 8000, workspace: "warm" }));
  try {
    await fast.connect();
    await slow.connect();
    for (let i = 0; i < 2; i++) await run(co, on("fast"));
    const first = co.c.submitJob(any()).id;
    await waitFor(() => co.c.getJob(first).status === "running", { what: "first job running" });
    const second = co.c.submitJob(any()).id;
    await sleep(100);
    assert.equal(co.c.getJob(second).status, "queued", "the second job should wait for fast, not go to slow");
    assert.match(co.c.getJob(second).waitingBecause ?? co.c.explainQueued(co.c.getJob(second)), /waiting for fast/);
    const [, j] = await waitJobs(co.c, [first, second], 10_000);
    assert.equal(j.workerId, "fast", assigned(co, j.id));
    assert.ok(systemLog(co.c, second).some((l) => /waiting for fast: .*slow expected/.test(l)), systemLog(co.c, second).join("\n"));
  } finally {
    await fast.close();
    await slow.close();
    await co.close();
  }
});

test("a held job goes to a free worker once the busy one overruns its estimate", async () => {
  const co = await startCoordinator();
  const fast = scripted(co, "fast", 2000, (n) => (n < 2 ? { ms: 300, workspace: "warm" } : { hang: true }));
  const slow = scripted(co, "slow", 500, () => ({ ms: 3000, workspace: "warm" }));
  try {
    await fast.connect();
    await slow.connect();
    for (let i = 0; i < 2; i++) await run(co, on("fast"));
    const stuck = co.c.submitJob(any()).id;
    await waitFor(() => co.c.getJob(stuck).status === "running", { what: "stuck job running" });
    const next = co.c.submitJob(any()).id;
    await sleep(50);
    assert.equal(co.c.getJob(next).status, "queued", "expected to wait for fast at first");
    await sleep(500); // fast's job is now past its 0.3 s estimate
    fast.heartbeat({ runningJobs: [stuck] });
    const [j] = await waitJobs(co.c, [next], 5000);
    assert.equal(j.workerId, "slow", assigned(co, j.id));
    assert.match(assigned(co, j.id), /fast busy/);
  } finally {
    await fast.close();
    await slow.close();
    await co.close();
  }
});
