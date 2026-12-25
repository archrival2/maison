// Workers report their build commit; list_workers flags out-of-date workers; the coordinator only sends
// message types a worker declared in `features` (older workers declare none).
import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeWorker, shellJob, startCoordinator, waitFor, waitJobs } from "../helpers.mjs";
import { buildInfo } from "../../packages/shared/dist/index.js";

test("list_workers shows each worker's version and whether it is up to date with the coordinator", async () => {
  const co = await startCoordinator();
  const me = buildInfo();
  const cur = new FakeWorker(co.url, "current", { info: { agentVersion: `${me.version}+${me.commit}`, commit: me.commit } });
  const old = new FakeWorker(co.url, "behind", { info: { agentVersion: "0.1.0" } });
  try {
    await cur.connect();
    await old.connect();
    const ws = Object.fromEntries(co.c.listWorkers().map((w) => [w.workerId, w]));
    assert.equal(ws.current.upToDate, true, JSON.stringify(ws.current));
    assert.equal(ws.current.version, me.commit);
    assert.equal(ws.behind.upToDate, false);
    assert.ok(ws.behind.version, "older workers still show a version");
  } finally {
    await cur.close();
    await old.close();
    await co.close();
  }
});

test("job_ack only goes to workers that declared it; an older worker still runs jobs", async () => {
  const co = await startCoordinator();
  const legacy = new FakeWorker(co.url, "legacy", { lossless: true });
  const modern = new FakeWorker(co.url, "modern", { lossless: true, features: ["jobAck", "finishedJobs", "rebench"] });
  try {
    await legacy.connect();
    const a = co.c.submitJob(shellJob({ kind: "git", url: "x", ref: "main" }, "echo", { requirements: { workerId: "legacy" } })).id;
    await waitJobs(co.c, [a], 10_000);
    await modern.connect();
    const b = co.c.submitJob(shellJob({ kind: "git", url: "x", ref: "main" }, "echo", { requirements: { workerId: "modern" } })).id;
    await waitJobs(co.c, [b], 10_000);
    await waitFor(() => modern.acks.includes(b), { what: "ack to modern worker" });
    assert.equal(co.c.getJob(a).status, "passed");
    assert.deepEqual(legacy.received.filter((m) => !["registered", "job"].includes(m.type)).map((m) => m.type), []);
    const reg = modern.received.find((m) => m.type === "registered");
    assert.ok(Array.isArray(reg.features) && reg.features.includes("jobAck"), "coordinator announces its features");
  } finally {
    await legacy.close();
    await modern.close();
    await co.close();
  }
});

test("a message type the coordinator doesn't know is ignored without dropping the worker", async () => {
  const co = await startCoordinator();
  const w = new FakeWorker(co.url, "future");
  try {
    await w.connect();
    w.send({ type: "from_the_future", x: 1 });
    w.heartbeat({ healthy: false, problem: "after unknown" });
    await waitFor(() => co.c.workers.get("future")?.problem === "after unknown", { what: "heartbeat after unknown message" });
    assert.equal(co.c.unknownMessages?.get("from_the_future"), 1, "unknown types are counted, not warned about each time");
  } finally {
    await w.close();
    await co.close();
  }
});
