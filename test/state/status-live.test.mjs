// What /api/status adds for the dashboard: live stage of running jobs, warm clones per repo, coordinator health.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cliPush, FakeWorker, makeRepo, shellJob, startCoordinator, waitFor } from "../helpers.mjs";

const status = async (url) => (await fetch(`${url}/api/status`)).json();

test("a running job shows its current stage and stage times; repos show warm clones; coordinator health", async () => {
  const co = await startCoordinator();
  const w = new FakeWorker(co.url, "prog", { runMs: 1e9, maxJobs: 1, features: ["jobAck", "finishedJobs", "jobProgress"] });
  try {
    await w.connect();
    const repo = makeRepo();
    const pushed = await cliPush(co.url, repo.dir, "--repo", "proj");
    w.heartbeat({ warmRepos: ["proj"] });
    const id = co.c.submitJob(shellJob({ kind: "bundle", bundleId: pushed.bundleId, headSha: pushed.headSha }, "echo", { repoName: "proj" })).id;
    await waitFor(() => w.running.has(id), { what: "dispatch" });
    await new Promise((r) => setTimeout(r, 60));
    w.send({ type: "job_progress", jobId: id, step: "install" });
    await new Promise((r) => setTimeout(r, 60));
    w.send({ type: "job_progress", jobId: id, step: "test" });
    await waitFor(async () => (await status(co.url)).jobs.find((j) => j.id === id)?.stage === "test", { what: "stage test" });
    const s = await status(co.url);
    const j = s.jobs.find((x) => x.id === id);
    assert.ok(j.timings.prepMs >= 40, JSON.stringify(j.timings));
    assert.ok(j.timings.buildMs >= 40, "install counts as build");
    assert.ok(j.timings.testMs >= 0);
    const r = s.repos.find((x) => x.name === "proj");
    assert.ok(r, JSON.stringify(s.repos));
    assert.equal(r.warmOn, 1);
    assert.equal(r.warmKnown, 1);
    await waitFor(async () => (await status(co.url)).repos.find((x) => x.name === "proj")?.sizeBytes > 0, { what: "repo size" });
    assert.ok(s.health.dataFreeBytes > 0);
    assert.ok(s.health.dbBytes > 0);
    assert.equal(typeof s.health.errors, "number");
    assert.ok(s.coordinator.url && s.coordinator.host);
  } finally {
    await w.close();
    await co.close();
  }
});

test("job_progress is only accepted from the worker running the job", async () => {
  const co = await startCoordinator();
  const a = new FakeWorker(co.url, "a", { runMs: 1e9, maxJobs: 1, features: ["jobProgress"] });
  const b = new FakeWorker(co.url, "b", { runMs: 1e9, maxJobs: 1, features: ["jobProgress"] });
  try {
    await a.connect();
    await b.connect();
    const id = co.c.submitJob(shellJob({ kind: "git", url: "x", ref: "main" }, "echo", { requirements: { workerId: "a" } })).id;
    await waitFor(() => a.running.has(id), { what: "dispatch" });
    b.send({ type: "job_progress", jobId: id, step: "test" });
    a.heartbeat();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((await status(co.url)).jobs.find((j) => j.id === id).stage, "prep");
  } finally {
    await a.close();
    await b.close();
    await co.close();
  }
});

test("a worker whose connection closes shows as disconnected at once, before the offline timeout", async () => {
  const co = await startCoordinator();
  const w = new FakeWorker(co.url, "leaving");
  try {
    await w.connect();
    assert.equal((await status(co.url)).workers[0].connected, true);
    await w.close();
    await waitFor(async () => (await status(co.url)).workers[0].connected === false, { timeoutMs: 2000, what: "disconnected" });
    const ws = (await status(co.url)).workers[0];
    assert.equal(ws.online, true, "still online until the offline timeout (it may reconnect)");
    assert.equal(typeof ws.disconnectedSec, "number");
  } finally {
    await co.close();
  }
});
