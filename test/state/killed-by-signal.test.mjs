// A job killed by a signal Maison didn't send (the system's out-of-memory killer, someone's kill) says so by name.
import { test } from "node:test";
import assert from "node:assert/strict";
import { makeRepo, shellJob, startCoordinator, startRealWorker, waitFor, waitJobs } from "../helpers.mjs";

test("a job killed from outside Maison names the signal and says Maison didn't send it", { skip: process.platform === "win32" && "no signals on Windows" }, async () => {
  const co = await startCoordinator();
  const repo = makeRepo();
  const w = startRealWorker(co.url, { workerId: "sig" });
  try {
    await waitFor(() => co.c.workers.get("sig")?.status === "online", { timeoutMs: 30_000, what: "worker online" });
    const id = co.c.submitJob(shellJob({ kind: "git", url: repo.dir, ref: "main" }, "kill -KILL $$")).id;
    await waitJobs(co.c, [id], 30_000);
    assert.equal(co.c.getJob(id).status, "failed");
    const lines = co.c.getLogs(id, 0, 1000).lines;
    assert.ok(lines.some((l) => /killed by SIGKILL.*not by Maison: often the system's out-of-memory killer/.test(l)), lines.join("\n"));
  } finally {
    await w.stop();
    await co.close();
  }
});
