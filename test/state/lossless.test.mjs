// A job that finishes while its worker is disconnected must keep its result, not be re-run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeWorker, makeRepo, shellJob, sleep, startCoordinator, startRealWorker, systemLog, waitFor, waitJobs } from "../helpers.mjs";

const assignments = (c, id) => systemLog(c, id).filter((l) => l.includes("assigned to"));

test("result produced while disconnected is delivered on reconnect and acknowledged", async () => {
  const co = await startCoordinator();
  const w = new FakeWorker(co.url, "flaky", { lossless: true, runMs: 1e9, maxJobs: 1, features: ["jobAck", "finishedJobs"] });
  try {
    await w.connect();
    const id = co.c.submitJob(shellJob({ kind: "git", url: "x", ref: "main" })).id;
    await waitFor(() => w.running.has(id), { what: "dispatch" });
    await w.close(); // connection drops (coordinator restart, Wi-Fi...)
    w.sendResultsOnline = false;
    w.running.delete(id);
    w.done(id); // finishes while disconnected: result kept as unacknowledged
    await w.connect(); // registers with finishedJobs, then resends the result
    const [j] = await waitJobs(co.c, [id], 10_000);
    assert.equal(j.status, "passed", systemLog(co.c, id).join("\n"));
    assert.equal(assignments(co.c, id).length, 1, "job must not be dispatched twice");
    await waitFor(() => w.acks.includes(id), { what: "job_ack" });
  } finally {
    await w.close();
    await co.close();
  }
});

test("coordinator restart while a real worker finishes a job: result kept, job not re-run", async () => {
  let co = await startCoordinator();
  const port = co.port;
  const home = co.home;
  const repo = makeRepo();
  const rw = startRealWorker(co.url, { workerId: "real-c3" });
  try {
    await waitFor(() => co.c.workers.get("real-c3")?.status === "online", { timeoutMs: 30_000, what: "worker online" });
    const id = co.c.submitJob(shellJob({ kind: "git", url: repo.dir, ref: "main" }, `node -e "setTimeout(() => console.log('slept'), 1000)"`)).id;
    await waitFor(() => systemLog(co.c, id).some((l) => l.includes("started on")), { what: "job start" });
    await co.close({ keep: true }); // coordinator goes away mid-job
    await sleep(2500); // job finishes while the coordinator is down
    co = await startCoordinator({ home, cfg: { port } });
    const [j] = await waitJobs(co.c, [id], 30_000);
    assert.equal(j.status, "passed", systemLog(co.c, id).join("\n") + "\n" + rw.log());
    assert.equal(j.attempts, 1, "job was re-run: " + systemLog(co.c, id).join("\n"));
    assert.equal(assignments(co.c, id).length, 1);
  } finally {
    await rw.stop();
    await co.close();
  }
});
