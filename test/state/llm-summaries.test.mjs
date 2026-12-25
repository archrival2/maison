// AI failure summaries from workers' local model servers. Off by default; asynchronous (the verdict comes
// first and never changes); fail-open (no server, a server that dies mid-request, a wrong answer: no summary, nothing
// else affected); the pinned model only; primary then fallback; labelled as AI-generated in the job view.
// Requests reach the worker's server through the worker's connection (relay), and only models that
// passed the summary eval write summaries (these tests mark theirs as passed; evals have their own test).
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { FakeWorker, ROOT, shellJob, sleep, startCoordinator, waitJobs } from "../helpers.mjs";

const { aiInput, contradiction, names } = await import(pathToFileURL(path.join(ROOT, "packages/coordinator/dist/summary.js")).href);
const { LlmProbe } = await import(pathToFileURL(path.join(ROOT, "packages/worker/dist/llm.js")).href);
const { engineCandidates, loadDefinitions, builtinDefinitionsDir, probeEngine } = await import(pathToFileURL(path.join(ROOT, "packages/shared/dist/index.js")).href);
const ENGINES = loadDefinitions([builtinDefinitionsDir(), path.join(ROOT, "test/fixtures/definitions")]).engines;

const MODEL = "hf:Qwen4-35B-A3B";
const GOOD = "Failed: ApplyDiscount_TenPercent_ReducesPrice\nCause: divides by 10 instead of 100.\nWhere: PriceCalculator.cs:8";

/** An OpenAI-compatible server. mode: "ok" | "drop" (close the socket mid-request) | a reply text. */
async function fakeModelServer({ mode = "ok", delayMs = 0, reply = GOOD } = {}) {
  const requests = [];
  const srv = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    if (req.url.endsWith("/models")) return res.end(JSON.stringify({ object: "list", data: [{ id: MODEL, name: "Qwen4 35B A3B" }, { id: "other" }] }));
    requests.push(JSON.parse(body));
    if (mode === "drop") return req.socket.destroy();
    await sleep(delayMs);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: reply } }] }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${srv.address().port}/inference/v1`;
  return { url, requests, close: () => new Promise((r) => srv.close(r)) };
}

/** A worker that fails every job with one failing test, and reports `llm` servers in its heartbeats. */
function failingWorker(co, id, llm) {
  // Mark the pinned model as having passed the summary eval on this server.
  co.c.db.prepare("INSERT OR REPLACE INTO model_evals (model_key, set_hash, named, total, contradictions, passed, ran_at) VALUES (?, ?, 20, 20, 0, 1, 0)").run(`${id}/gpuengine/${MODEL}`, co.c.evals.hash);
  const fw = new FakeWorker(co.url, id, {
    relay: { gpuengine: llm?.[0]?.url },
    onJob: (job, w) => {
      w.send({ type: "job_started", jobId: job.jobId });
      w.send({ type: "log", jobId: job.jobId, stream: "stdout", data: "  Failed ApplyDiscount_TenPercent_ReducesPrice\n  Assert.Equal() Failure: Expected 90 Actual 0\n" });
      setTimeout(() => {
        w.send({
          type: "job_done",
          jobId: job.jobId,
          status: "failed",
          exitCode: 1,
          durationMs: 50,
          summary: { failures: [{ name: "Shop.Tests.ApplyDiscount_TenPercent_ReducesPrice", message: "Expected 90 Actual 0" }], errors: [], steps: [], tests: { total: 3, passed: 2, failed: 1, skipped: 0 } },
        });
      }, 20);
    },
  });
  const beat = () => fw.heartbeat(llm ? { llm } : {});
  // Point the relay at another server (as if the worker's server moved), and report it.
  const serve = (l) => ((fw.o.relay = { gpuengine: l?.[0]?.url }), fw.heartbeat(l ? { llm: l } : {}));
  return { fw, beat, serve };
}

// A server with its pinned model loaded now (the worker measured its GPU memory), as a worker reports it.
const srvFact = (url, loaded = true) => [
  {
    id: "gpuengine",
    engine: "gpuengine",
    url,
    models: [MODEL, "other"],
    entries: [{ id: MODEL, ...(loaded === "unknown" ? {} : { loaded }) }, { id: "other", loaded: false }],
    model: MODEL,
    ...(loaded === "unknown" ? {} : { loaded }),
  },
];
const submit = (co, workerId) => co.c.submitJob(shellJob({ kind: "git", url: "x", ref: "main" }, "dotnet test", { requirements: { workerId } })).id;

test("no model server anywhere: failed jobs finish as before, no aiSummary, and the pool reports no models", async () => {
  const co = await startCoordinator({ core: { aiSummaries: { enabled: true } } });
  const { fw, beat } = failingWorker(co, "plain");
  try {
    await fw.connect();
    beat();
    const [j] = await waitJobs(co.c, [submit(co, "plain")]);
    await co.c.aiIdle();
    assert.equal(j.status, "failed");
    assert.equal(co.c.getJob(j.id).aiSummary, undefined);
    assert.deepEqual(co.c.status().models.servers, []);
    assert.equal(co.c.status().models.aiSummaries, true);
  } finally {
    await fw.close();
    await co.close();
  }
});

test("the summary arrives after the verdict, from the pinned model with the tested settings, labelled as AI-generated", async () => {
  const m = await fakeModelServer({ delayMs: 400 });
  const co = await startCoordinator({ core: { aiSummaries: { enabled: true } } });
  const { fw, beat } = failingWorker(co, "pc-2", srvFact(m.url));
  try {
    await fw.connect();
    beat();
    await sleep(50);
    const t0 = Date.now();
    const id = submit(co, "pc-2");
    const [j] = await waitJobs(co.c, [id]);
    assert.ok(Date.now() - t0 < 350, `verdict took ${Date.now() - t0} ms: it must not wait for the model`);
    assert.equal(j.status, "failed");
    assert.equal(j.aiSummary, undefined, "not there yet");
    await co.c.aiIdle();
    const after = co.c.getJob(id);
    assert.equal(after.status, "failed");
    assert.equal(after.exitCode, 1);
    assert.equal(after.aiSummary.text, GOOD);
    assert.equal(after.aiSummary.workerId, "pc-2");
    const req = m.requests[0];
    assert.equal(req.model, MODEL, "only the pinned model, never another listed one");
    assert.equal(req.temperature, 0);
    assert.equal(req.max_tokens, 200);
    assert.equal(req.reasoning_effort, "none");
    assert.match(req.messages[0].content, /ApplyDiscount_TenPercent_ReducesPrice/);
    const view = (await import(pathToFileURL(path.join(ROOT, "packages/coordinator/dist/core.js")).href)).jobView(co.c, after);
    assert.equal(view.aiSummary.text, GOOD);
    assert.match(view.aiSummary.label, /AI-generated .* may be wrong\. Raw log: maison logs j-/);
    const { formatVerdict } = await import(pathToFileURL(path.join(ROOT, "packages/shared/dist/index.js")).href);
    const text = formatVerdict(view);
    assert.match(text, /^failed: /, "the verdict still comes first");
    assert.match(text, /AI summary \(AI-generated[^\n]*\):\n  Failed: ApplyDiscount_TenPercent_ReducesPrice\n  Cause: divides by 10/);
    assert.deepEqual(co.c.status().models.servers.map((s) => [s.workerId, s.model, s.role]), [["pc-2", MODEL, "primary"]]);
    const sv = co.c.status().models.servers[0];
    assert.deepEqual([sv.workerId, sv.engine, sv.exposed, sv.exposedBy, sv.model, sv.listed, sv.loaded, sv.role], ["pc-2", "gpuengine", true, "pin", MODEL, 2, true, "primary"]);
    assert.equal(sv.models.find((x) => x.id === MODEL).summaries.state, "passed");
    assert.equal(fw.relayed.length, 1, "the request went through the worker's connection");
    // A failed plugin job (a render piece) gets no summary: the model server shares the GPU the pieces need.
    const rj = co.c.submitJob({ repoName: "scene", source: { kind: "none" }, type: "plugin", action: "blender-render", requirements: { workerId: "nobody-here" }, plugin: { name: "blender-render", hash: "0", params: {}, split: "none", gpu: true, key: "k", unit: "frame", units: "frames", title: "blender-render" } });
    co.c.finish(rj.id, { status: "failed", exitCode: 1, durationMs: 5, summary: { failures: [], errors: ["GPU failure"], steps: [] } });
    await co.c.aiIdle();
    assert.equal(m.requests.length, 1, "no model request for the plugin job");
    assert.equal(co.c.getJob(rj.id).aiSummary, undefined);
  } finally {
    await fw.close();
    await co.close();
    await m.close();
  }
});

test("a server that dies mid-request: the fallback answers; when every server dies there is no summary and nothing else changes", async () => {
  const dead = await fakeModelServer({ mode: "drop" });
  const alive = await fakeModelServer();
  const co = await startCoordinator({ core: { aiSummaries: { enabled: true, workers: ["pc-2", "pc-1"] } } });
  const a = failingWorker(co, "pc-1", srvFact(alive.url));
  const b = failingWorker(co, "pc-2", srvFact(dead.url));
  try {
    await a.fw.connect();
    await b.fw.connect();
    a.beat();
    b.beat();
    await sleep(50);
    const [j] = await waitJobs(co.c, [submit(co, "pc-2")]);
    await co.c.aiIdle();
    assert.equal(dead.requests.length, 1, "the primary was tried first");
    assert.equal(co.c.getJob(j.id).aiSummary?.workerId, "pc-1");

    a.serve(srvFact(dead.url));
    await sleep(50);
    const [k] = await waitJobs(co.c, [submit(co, "pc-1")]);
    await co.c.aiIdle();
    const after = co.c.getJob(k.id);
    assert.equal(after.status, "failed");
    assert.equal(after.aiSummary, undefined);
    assert.equal(co.c.workers.get("pc-1").status, "online");
  } finally {
    await a.fw.close();
    await b.fw.close();
    await co.close();
    await dead.close();
    await alive.close();
  }
});

test("off by default; a summary that contradicts the test results is not shown", async () => {
  const m = await fakeModelServer({ reply: "Failed: build/compile\nCause: CS0029.\nWhere: unknown" });
  const off = await startCoordinator();
  const x = failingWorker(off, "pc-2", srvFact(m.url));
  try {
    await x.fw.connect();
    x.beat();
    await sleep(50);
    await waitJobs(off.c, [submit(off, "pc-2")]);
    await off.c.aiIdle();
    assert.equal(m.requests.length, 0, "no request while off");
  } finally {
    await x.fw.close();
    await off.close();
  }
  const on = await startCoordinator({ core: { aiSummaries: { enabled: true } } });
  const y = failingWorker(on, "pc-2", srvFact(m.url));
  try {
    await y.fw.connect();
    y.beat();
    await sleep(50);
    const [j] = await waitJobs(on.c, [submit(on, "pc-2")]);
    await on.c.aiIdle();
    assert.equal(on.c.getJob(j.id).aiSummary, undefined);
    assert.ok(on.c.getLogs(j.id, 0, 100).lines.some((l) => /AI summary from pc-2 not shown: .*build failed; 1 test/.test(l)));
  } finally {
    await y.fw.close();
    await on.close();
    await m.close();
  }
});

test("helpers: input keeps failures first, contradiction rules, test names in every runner's style", () => {
  const lines = [...Array.from({ length: 2000 }, (_, i) => `noise ${i} ${"x".repeat(40)}`)];
  lines[100] = "  Failed Shop.Tests.Discount [12 ms]";
  const input = aiInput(lines);
  assert.ok(input.length <= 12_000, `${input.length}`);
  assert.ok(input.startsWith("noise 98"), "failure section (2 lines before) first");
  assert.match(input, /noise 1999/, "then the tail");

  const det = { failures: [{ name: "A.B.Slugify_ProducesExpected(input: \"x\")" }], errors: [], tests: { total: 2 } };
  assert.equal(contradiction("Failed: Slugify_ProducesExpected\nCause: c", det), undefined);
  assert.match(contradiction("Failed: build/compile\nCause: c", det), /build failed/);
  assert.match(contradiction("Failed: none\nCause: c", det), /nothing failed/);
  assert.match(contradiction("Failed: OtherTest\nCause: c", det), /names none/);
  assert.equal(contradiction("Failed: build/compile\nCause: c", { failures: [], errors: ["x.cs(1,1): error CS1"], tests: undefined }), undefined);
  assert.ok(names("Failed: build/compile", "compile"));
  assert.ok(names("Failed: test_total_includes_vat", "tests/test_invoice.py::test_total_includes_vat"), "pytest");
  assert.ok(names("Failed: keeps quoted strings together", "tokenizer › keeps quoted strings together"), "jest");
  assert.ok(names("Failed: pads cents to two digits", "src/money.test.ts > formatMoney > pads cents to two digits"), "vitest");
  assert.ok(names("Failed: rounds_half_to_even", "money::tests::rounds_half_to_even"), "cargo");
});

test("worker probe: finds an engine at its address, pins only the configured model, withdraws it when it goes away, logs only changes", async () => {
  const m = await fakeModelServer();
  const port = Number(new URL(m.url).port);
  const { candidates } = engineCandidates(ENGINES, { detect: true, ports: { gpuengine: port, ollama: 9, lmstudio: 9, jan: 9, koboldcpp: 9, magnitude: 9 }, pin: "Qwen4 35B A3B" });
  const mag = candidates.find((c) => c.id === "gpuengine");
  assert.equal(mag.url, m.url, "The engine's API root on its (moved) port");
  const r = await probeEngine(mag);
  assert.deepEqual([r.id, r.engine, r.model, r.loadedBy, r.models.map((x) => x.id)], ["gpuengine", "gpuengine", MODEL, "gpu", [MODEL, "other"]]);
  assert.equal((await probeEngine({ ...mag, pin: undefined })).model, undefined, "no model pinned: listed, never used");
  const logs = [];
  // 2 s per probe: on a busy Windows machine during a full suite, the local stand-in once took longer than 500 ms
  // to answer, and the probe counted it gone.
  const p = new LlmProbe({ candidates, timeoutMs: 2000, log: (s) => logs.push(s) });
  await p.tick(true);
  await p.tick();
  assert.deepEqual(p.servers().map((x) => x.id), ["gpuengine"]);
  assert.equal(p.candidate("gpuengine").url, m.url);
  assert.equal(p.candidate("ollama"), undefined, "only servers it found are relayed to");
  assert.equal(logs.length, 1, "one line at startup, none while nothing changes");
  await m.close();
  await p.tick();
  assert.deepEqual(p.servers(), []);
  assert.equal(logs.length, 2);
  assert.match(logs[1], /none$/);
});

test("a server that hangs: the summary falls back after the timeout, the log says why, and later jobs skip it for a while", async () => {
  const hang = http.createServer(() => {}); // accepts, never answers
  await new Promise((r) => hang.listen(0, "127.0.0.1", r));
  const hangUrl = `http://127.0.0.1:${hang.address().port}/inference/v1`;
  const alive = await fakeModelServer();
  const co = await startCoordinator({ core: { aiSummaries: { enabled: true, workers: ["pc-2", "pc-1"], timeoutMs: 400, backoffMs: 60_000 } } });
  const a = failingWorker(co, "pc-1", srvFact(alive.url));
  const b = failingWorker(co, "pc-2", srvFact(hangUrl));
  try {
    await a.fw.connect();
    await b.fw.connect();
    a.beat();
    b.beat();
    await sleep(50);
    const t0 = Date.now();
    const [j] = await waitJobs(co.c, [submit(co, "pc-2")]);
    assert.ok(Date.now() - t0 < 350, "verdict at normal latency");
    assert.equal(j.attempts, 1, "nothing requeued");
    await co.c.aiIdle();
    assert.equal(co.c.getJob(j.id).aiSummary?.workerId, "pc-1");
    const why = co.c.getLogs(j.id, 0, 100).lines.find((l) => /AI summary/.test(l)) ?? "";
    assert.match(why, /pc-2 timed out after [0-9.]+ s; used pc-1/, why);

    // The next failure: pc-2 is skipped (backed off), so the summary doesn't wait for the timeout again.
    const [k] = await waitJobs(co.c, [submit(co, "pc-2")]);
    const t1 = Date.now();
    await co.c.aiIdle();
    assert.ok(Date.now() - t1 < 300, `second summary took ${Date.now() - t1} ms: it waited for the dead server`);
    assert.equal(co.c.getJob(k.id).aiSummary?.workerId, "pc-1");
    assert.match(co.c.getLogs(k.id, 0, 100).lines.find((l) => /AI summary/.test(l)) ?? "", /pc-2 skipped \(failed \d+ s ago: timed out\); used pc-1/);
    assert.equal(co.c.status().models.servers.find((s) => s.workerId === "pc-2").role, "backing off");
  } finally {
    await a.fw.close();
    await b.fw.close();
    await co.close();
    hang.closeAllConnections();
    await new Promise((r) => hang.close(r));
    await alive.close();
  }
});

test("the worker can't reach its own model server (connection refused): the relay says so and the summary falls back", async () => {
  const alive = await fakeModelServer();
  const closed = http.createServer();
  await new Promise((r) => closed.listen(0, "127.0.0.1", r));
  const deadPort = closed.address().port;
  await new Promise((r) => closed.close(r)); // nothing listens there now: connection refused
  const co = await startCoordinator({ core: { aiSummaries: { enabled: true, workers: ["pc-2", "pc-1"] } } });
  const a = failingWorker(co, "pc-1", srvFact(alive.url));
  const b = failingWorker(co, "pc-2", srvFact(`http://127.0.0.1:${deadPort}/v1`));
  try {
    await a.fw.connect();
    await b.fw.connect();
    a.beat();
    b.beat();
    await sleep(50);
    const [j] = await waitJobs(co.c, [submit(co, "pc-2")]);
    await co.c.aiIdle();
    assert.equal(co.c.getJob(j.id).aiSummary?.workerId, "pc-1");
    assert.match(co.c.getLogs(j.id, 0, 100).lines.find((l) => /AI summary/.test(l)) ?? "", /pc-2 unreachable \(connection refused\) after [0-9.]+ s; used pc-1/);
  } finally {
    await a.fw.close();
    await b.fw.close();
    await co.close();
    await alive.close();
  }
});

test("a server without its model loaded (or not known to have it) gets no request at all: no summary, and the gateway says so", async () => {
  // A request to an idle server makes it load a model, which can take the whole GPU from the owner (seen: a GPU-loaded engine
  // loading 23 GB on both Windows workers after a summary request).
  const idle = await fakeModelServer();
  const unknown = await fakeModelServer();
  const co = await startCoordinator({ core: { aiSummaries: { enabled: true, workers: ["pc-2", "pc-1"] } } });
  const a = failingWorker(co, "pc-2", srvFact(idle.url, false));
  const b = failingWorker(co, "pc-1", srvFact(unknown.url, "unknown"));
  try {
    await a.fw.connect();
    await b.fw.connect();
    a.beat();
    b.beat();
    await sleep(50);
    const [j] = await waitJobs(co.c, [submit(co, "pc-2")]);
    await co.c.aiIdle();
    assert.equal(j.status, "failed");
    assert.equal(co.c.getJob(j.id).aiSummary, undefined);
    const res = await fetch(`${co.url}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "hi" }] }) });
    assert.equal(res.status, 404);
    assert.match((await res.json()).error.message, /listed on pc-2\/gpuengine, pc-1\/gpuengine but not loaded there\. Loading a different model makes that server reload/);
    assert.equal(idle.requests.length + unknown.requests.length, 0, "nothing reached either server");
  } finally {
    await a.fw.close();
    await b.fw.close();
    await co.close();
    await idle.close();
    await unknown.close();
  }
});

test("the worker finds the process serving a local model server's port (to measure the GPU memory it holds)", async () => {
  const { listenerPid } = await import(pathToFileURL(path.join(ROOT, "packages/worker/dist/llm.js")).href);
  const m = await fakeModelServer();
  try {
    assert.equal(await listenerPid(Number(new URL(m.url).port)), process.pid);
  } finally {
    await m.close();
  }
});
