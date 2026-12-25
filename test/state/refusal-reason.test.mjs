// A job no registered worker can run says which plain requirement no worker meets. Found in
// use: jobs submitted with `--label dogfood-...` were refused as "no registered worker satisfies the
// type/action/requirements", which read like a broken pool; --label asks for a worker label.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeWorker, shellJob, startCoordinator, waitFor } from "../helpers.mjs";

const SRC = { kind: "git", url: "x", ref: "main" };

test("a refused job names the label or OS no registered worker has", async () => {
  const co = await startCoordinator();
  const w = new FakeWorker(co.url, "lin", { info: { labels: ["gpu"], os: { family: "linux", version: "x", arch: "x64" } } });
  try {
    await w.connect();
    await waitFor(() => co.c.listWorkers({ onlineOnly: true }).length === 1, { what: "worker" });
    const why = (req) => co.c.explainQueued(co.c.getJob(co.c.submitJob(shellJob(SRC, "echo", { requirements: req })).id));
    assert.match(why({ labels: ["dogfood-sample"] }), /^no registered worker satisfies the type\/action\/requirements \(no worker has the label dogfood-sample: --label asks for a worker label, it doesn't tag the job; labels in the pool: gpu\)$/);
    assert.match(why({ os: "windows" }), /\(no windows worker\)$/);
    assert.throws(() => co.c.submitGroup(shellJob(SRC, "echo", { requirements: { labels: ["x"] } })), /no online worker can run this job on any OS.*no worker has the label x/);
  } finally {
    w.ws?.close();
    await co.close();
  }
});
