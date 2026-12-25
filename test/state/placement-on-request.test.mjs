// A worker with placement "on-request" (a laptop someone works on) takes only jobs pinned to it (not even a
// job no other worker could run); ordinary jobs wait for the other workers rather than overflow onto it, and a job
// only it could run is refused with how to pin it. Its agents are offered only to tasks pinned there.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { FakeWorker, ROOT, cliPush, makeRepo, rmQuiet, shellJob, startCoordinator, waitFor, waitJobs } from "../helpers.mjs";

const imp = (p) => import(pathToFileURL(path.join(ROOT, p)).href);
const { agentsListText } = await imp("packages/shared/dist/report.js");
const { jobView } = await imp("packages/coordinator/dist/core.js");
const shell = [{ type: "shell", versions: ["sh"], actions: ["run"], tools: {} }];

test("on-request placement: pinned jobs go there; overflow waits for the others; a job only it could run is refused, saying how to pin it", async () => {
  const co = await startCoordinator();
  const repo = makeRepo();
  const src = { kind: "git", url: repo.dir, ref: "main" };
  const lap = new FakeWorker(co.url, "lap", { runMs: 50, info: { os: { family: "macos", version: "t", arch: "arm64" }, capabilities: shell, placement: "on-request" } });
  const big = new FakeWorker(co.url, "big", { runMs: 1500, info: { capabilities: shell } });
  try {
    await lap.connect();
    await big.connect();
    // Ordinary jobs: big only, even while big is busy and lap is idle.
    const a = co.c.submitJob(shellJob(src, "echo a")).id;
    const b = co.c.submitJob(shellJob(src, "echo b")).id;
    await waitFor(() => co.c.getJob(a).status === "running" && co.c.getJob(b).status === "queued", { what: "a on big, b waiting" });
    assert.equal(co.c.getJob(a).workerId, "big");
    assert.match(co.c.explainQueued(co.c.getJob(b)), /lap takes only jobs pinned to it: --worker lap/);
    // Something only lap has (macOS), unpinned: refused (no machine will take it), naming the pin.
    const mac = co.c.submitJob({ ...shellJob(src, "echo mac"), requirements: { os: "macos" } }).id;
    const v = jobView(co.c, co.c.getJob(mac));
    assert.equal(v.noMatchingWorker, true);
    assert.equal(v.waitingBecause, "no worker takes it without a pin (lap takes only jobs pinned to it: --worker lap)");
    co.c.cancelJob(mac, "test");
    // A need only lap meets: refused at submit, saying lap meets it and how to pin.
    assert.equal(
      co.c.needsProblem({ type: "shell", action: "run", command: "echo kvm", requirements: { needs: ["os=macos"] } }),
      'no worker meets "os=macos". Closest: big has os=linux; lap meets it but takes only jobs pinned to it: --worker lap',
    );
    assert.equal(co.c.needsProblem({ type: "shell", action: "run", command: "echo kvm", requirements: { needs: ["os=macos"], workerId: "lap" } }), undefined);
    // Pinned to lap (with or without the macOS need): lap takes them.
    const pinned = co.c.submitJob({ ...shellJob(src, "echo pinned"), requirements: { workerId: "lap" } }).id;
    const macPinned = co.c.submitJob({ ...shellJob(src, "echo mac"), requirements: { os: "macos", workerId: "lap" } }).id;
    await waitJobs(co.c, [a, b, pinned, macPinned], 20_000);
    assert.equal(co.c.getJob(b).workerId, "big");
    assert.equal(co.c.getJob(pinned).workerId, "lap");
    assert.equal(co.c.getJob(macPinned).workerId, "lap");
    assert.equal(co.c.getJob(mac).status, "cancelled", "never ran on lap");
  } finally {
    await lap.close();
    await big.close();
    await co.close();
    rmQuiet(repo.dir);
  }
});

test("an agent offered only on an on-request machine: refused without a pin (auto and flows too), runs with one", async () => {
  const co = await startCoordinator();
  const repo = makeRepo({ "sum.mjs": "export const sum = (a, b) => a + b;\n" });
  const caps = [...shell, { type: "agent", versions: ["1"], actions: ["patch", "ask", "review"], tools: {} }];
  const lap = new FakeWorker(co.url, "lap", { runMs: 50, features: ["artifacts"], info: { capabilities: caps, placement: "on-request", facts: { "agent.codex": "9.9.9", "agent.claude": "2.0.0", sandbox: "seatbelt" } } });
  const big = new FakeWorker(co.url, "big", { runMs: 50, info: { capabilities: shell } });
  try {
    await lap.connect();
    await big.connect();
    const offers = await (await fetch(`${co.url}/api/agents`)).json();
    assert.deepEqual(offers.find((o) => o.agent === "codex").offered, [{ worker: "lap", version: "9.9.9", online: true, onRequest: true }]);
    const text = agentsListText(offers);
    assert.match(text, /^The machines below take only tasks pinned to them: name one with --worker, or worker in MCP\. Without one, `delegate` returns "agent unavailable"\./m);
    assert.match(text, /^codex: lap \(9\.9\.9, on request only: --worker lap\); modes ask, review, patch$/m);

    const { bundleId } = await cliPush(co.url, repo.dir);
    const post = (body) => fetch(`${co.url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ bundleId, ...body }) }).then(async (r) => ({ ...(await r.json()), http: r.status }));
    const before = co.c.listJobs(100).length;
    const ask = { name: "codex", mode: "ask", task: "what does sum do?" };
    const un = await post({ agent: ask });
    assert.equal(un.http, 422);
    assert.equal(un.error, "agent unavailable: no machine offers codex without a pin (lap takes only jobs pinned to it: --worker lap)");
    const auto = await post({ agent: { ...ask, name: "auto" } });
    assert.equal(auto.http, 422);
    assert.match(auto.error, /^agent unavailable: no agent is offered for ask; claude: on request only \(lap takes only jobs pinned to it: --worker lap\); codex: on request only/);
    const compete = await post({ agent: { name: "auto", mode: "patch", task: "fix it", test: "npm test" }, flow: { kind: "compete" } });
    assert.equal(compete.http, 422);
    assert.match(compete.error, /competing fixes need at least two agents; the pool offers none; claude: on request only/);
    const pipe = await post({ agent: { name: "codex", mode: "patch", task: "fix it", test: "npm test" }, flow: { kind: "pipeline", reviewer: "claude" } });
    assert.equal(pipe.http, 422);
    assert.match(pipe.error, /no machine offers (codex|claude) without a pin/);
    assert.equal(co.c.listJobs(100).length, before, "nothing queued");

    // Pinned to lap: offered, queued and run there (auto picks among lap's agents).
    const ok = await post({ agent: ask, requirements: { workerId: "lap" } });
    assert.equal(ok.http, 201, ok.error);
    const okAuto = await post({ agent: { ...ask, name: "auto" }, requirements: { workerId: "lap" } });
    assert.equal(okAuto.http, 201, okAuto.error);
    await waitJobs(co.c, [ok.jobId, okAuto.jobId], 20_000).catch((e) => {
      throw new Error(`${e.message}: ${co.c.explainQueued(co.c.getJob(ok.jobId))}`);
    });
    assert.equal(co.c.getJob(ok.jobId).workerId, "lap");
    assert.equal(co.c.getJob(okAuto.jobId).workerId, "lap");
    // A pinned compete: both candidates pinned to lap.
    const pc = await post({ agent: { name: "auto", mode: "patch", task: "fix it", test: "npm test" }, flow: { kind: "compete" }, requirements: { workerId: "lap" } });
    assert.equal(pc.http, 201, pc.error);
    assert.deepEqual(pc.jobs.map((j) => co.c.getJob(j.jobId).requirements.workerId), ["lap", "lap"]);
    await waitJobs(co.c, pc.jobs.map((j) => j.jobId), 20_000);
    assert.ok(pc.jobs.every((j) => co.c.getJob(j.jobId).workerId === "lap"));
  } finally {
    await lap.close();
    await big.close();
    await co.close();
    rmQuiet(repo.dir);
  }
});
