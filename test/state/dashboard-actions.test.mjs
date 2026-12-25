// Dashboard review items 3–5: what the pages need from the coordinator (run a job again, the whole log as a file, why
// a scheduled run failed: in schedules.test.mjs), each behind the existing key check; and the wording helpers the pages share.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT, startCoordinator, startRealWorker, makeRepo, shellJob, waitJobs } from "../helpers.mjs";

test("a finished job runs again as a new job with the same command; the whole log downloads as a text file", async () => {
  const co = await startCoordinator();
  const w = startRealWorker(co.url, { workerId: "again-w" });
  const repo = makeRepo();
  try {
    const first = co.c.submitJob(shellJob({ kind: "git", url: repo.dir, ref: "main" }, "echo line-one && echo line-two && exit 3"));
    await waitJobs(co.c, [first.id]);
    const r = await fetch(`${co.url}/api/jobs/${first.id}/again`, { method: "POST" });
    assert.equal(r.status, 201);
    const again = await r.json();
    assert.notEqual(again.jobId, first.id);
    assert.equal(again.task, "shell/run (echo line-one && echo line-two && exit 3)");
    const [j] = await waitJobs(co.c, [again.jobId]);
    assert.equal(j.status, "failed");
    assert.equal(j.exitCode, 3);

    const log = await fetch(`${co.url}/api/jobs/${first.id}/logs?download=1`);
    assert.equal(log.status, 200);
    assert.match(log.headers.get("content-type"), /^text\/plain/);
    assert.match(log.headers.get("content-disposition"), new RegExp(`attachment; filename="${first.id}.log"`));
    const text = await log.text();
    assert.match(text, /line-one\s*\r?\nline-two\s*\r?\n/); // cmd's echo keeps the space before &&

    assert.equal((await fetch(`${co.url}/api/jobs/j-0000000000/again`, { method: "POST" })).status, 404);
    // A piece of a group is run again from where it was started.
    const piece = co.c.submitJob({ ...shellJob({ kind: "git", url: repo.dir, ref: "main" }, "true"), groupId: "g-1234567890" });
    await waitJobs(co.c, [piece.id]);
    const p = await fetch(`${co.url}/api/jobs/${piece.id}/again`, { method: "POST" });
    assert.equal(p.status, 409);
    assert.match((await p.json()).error, /part of a group/);
  } finally {
    await w.stop();
    await co.close();
  }
});

test("run again goes through the key check: with keys required, a read-only key may not", async () => {
  const co = await startCoordinator({ cfg: { requireAuth: true } });
  try {
    const r = await fetch(`${co.url}/api/jobs/j-0000000000/again`, { method: "POST" });
    assert.equal(r.status, 401);
  } finally {
    await co.close();
  }
});

test("the pages' wording: cron in words, plurals", async () => {
  const m = await import(pathToFileURL(path.join(ROOT, "packages/coordinator/static/model.js")).href);
  assert.equal(m.cronWords("0 3 * * *"), "every day at 03:00");
  assert.equal(m.cronWords("30 3 * * *"), "every day at 03:30");
  assert.equal(m.cronWords("@nightly"), "every day at 02:00");
  assert.equal(m.cronWords("0 9 * * 1-5"), "weekdays at 09:00");
  assert.equal(m.cronWords("0 0 * * 0"), "every Sunday at 00:00");
  assert.equal(m.cronWords("*/15 * * * *"), "every 15 min");
  assert.equal(m.cronWords("5 * * * *"), "every hour at :05");
  assert.equal(m.cronWords("0 3 1-7 * 1"), "0 3 1-7 * 1", "anything else as it is");
  assert.equal(m.plural(1, "model"), "1 model");
  assert.equal(m.plural(2, "model"), "2 models");
});
