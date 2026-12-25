// Closing the coordinator: the server's close waits for requests still being handled, so whoever closes the database
// and removes the data folder next (the coordinator's own shutdown, or a test) doesn't pull them out from under a
// request. Before, a bundle being made lost its temp file and the sweeps found the database closed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { makeRepo, shellJob, startCoordinator } from "../helpers.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("close waits for a request still running before it reports closed; at most 5 s", async () => {
  const co = await startCoordinator();
  const id = co.c.submitJob(shellJob({ kind: "git", url: makeRepo().dir, ref: "main" })).id; // no worker: it stays queued
  // A request that is still being handled when the server closes: a wait for the job.
  const waiting = fetch(`${co.url}/api/jobs/${id}?wait=30`).catch(() => "socket closed");
  await sleep(300);
  let closed = false;
  const closing = co.close({ keep: true }).then(() => (closed = true));
  await sleep(500);
  assert.equal(closed, false, "not closed while the request is still running");
  // The job ends: the request finishes, and the close completes, with the database still open until then.
  assert.equal(co.c.cancelJob(id, "test").ok, true);
  await closing;
  assert.equal(closed, true);
  await waiting;
});

test("close with nothing running is immediate", async () => {
  const co = await startCoordinator();
  const t0 = Date.now();
  await co.close();
  assert.ok(Date.now() - t0 < 1000, `${Date.now() - t0} ms`);
});

test("a worker that hangs up during a bundle download leaves no uncaught error behind", async () => {
  const { cliPush } = await import("../helpers.mjs");
  const http = await import("node:http");
  const co = await startCoordinator();
  const repo = makeRepo({ "a.txt": "x".repeat(200_000) + Math.random() });
  const { bundleId } = await cliPush(co.url, repo.dir);
  const uncaught = [];
  const onError = (e) => uncaught.push(e);
  process.on("uncaughtException", onError);
  try {
    // Each request hangs up at a different moment: as it's sent, after a few ms, and when the headers arrive.
    for (let i = 0; i < 30; i++) {
      await new Promise((done) => {
        const req = http.request(`${co.url}/api/bundles/${bundleId}/fetch`, { method: "POST", headers: { "content-type": "application/json" } });
        req.on("error", () => done());
        req.on("close", () => done());
        req.on("response", (res) => (i % 3 === 2 ? req.destroy() : res.resume()));
        req.end(JSON.stringify({ haves: [] }));
        if (i % 3 === 0) setImmediate(() => req.destroy());
        if (i % 3 === 1) setTimeout(() => req.destroy(), i % 7);
      });
    }
    await sleep(500);
    const left = (await import("node:fs")).readdirSync(`${co.home}/bundles`).filter((f) => f.startsWith(".out-"));
    assert.deepEqual(left, [], "every temp file was removed");
  } finally {
    await co.close();
    // A failed lazy open surfaced late, after the requests had ended: give it the time to.
    await sleep(500);
    process.off("uncaughtException", onError);
  }
  assert.deepEqual(uncaught.map(String), []);
});
